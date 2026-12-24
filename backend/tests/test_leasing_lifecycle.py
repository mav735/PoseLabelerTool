import datetime
import pytest
from sqlalchemy import select
from app.actions import apply_action, open_image, undo_last
from app.models import Image, User, Lease
from app.db import make_engine, make_session_factory
from app.leasing import (OPEN, acquire, acquire_ahead, give, heartbeat, held_by_others,
                         lock_image, release, resume, sweep_expired, task_stats)
from tests.conftest import TEST_DB
from tests.test_actions import _two

T0 = datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc)


def _user_image(session):
    u = User(username="u1")
    session.add(u)
    session.add(Image(dataset="ds", stem="100", in_model_labeled=True))
    session.commit()
    return u


def test_heartbeat_extends_expiry(db_session):
    u = _user_image(db_session)
    acquire(db_session, "ds", "model", u.id, T0, 180)
    lease = db_session.query(Lease).one()
    later = T0 + datetime.timedelta(seconds=60)
    assert heartbeat(db_session, lease.id, later, 180) is True
    db_session.refresh(lease)
    assert lease.expires_at == later + datetime.timedelta(seconds=180)


def test_release_marks_released(db_session):
    u = _user_image(db_session)
    acquire(db_session, "ds", "model", u.id, T0, 180)
    lease = db_session.query(Lease).one()
    assert release(db_session, lease.id, T0) is True
    db_session.refresh(lease)
    assert lease.released_at is not None
    assert release(db_session, lease.id, T0) is False


def test_release_frees_for_reacquire(db_session):
    u = _user_image(db_session)
    assert acquire(db_session, "ds", "model", u.id, T0, 180) == "100"
    assert acquire(db_session, "ds", "model", u.id, T0, 180) is None
    assert release(db_session, db_session.query(Lease).one().id, T0) is True
    assert acquire(db_session, "ds", "model", u.id, T0, 180) == "100"


def test_sweep_expired_releases_stale(db_session):
    u = _user_image(db_session)
    acquire(db_session, "ds", "model", u.id, T0, 180)
    future = T0 + datetime.timedelta(seconds=200)
    assert sweep_expired(db_session, future) == 1
    assert acquire(db_session, "ds", "model", u.id, future, 180) == "100"
    assert sweep_expired(db_session, future) == 0


def _lapse(session):
    """Let the only lease run out; returns its id and a moment after that."""
    later = T0 + datetime.timedelta(seconds=200)
    lease_id = session.query(Lease).one().id
    assert sweep_expired(session, later) == 1
    return lease_id, later


def test_heartbeat_revives_a_lapsed_lease_while_the_image_is_free(db_session):
    # The laptop slept past the timeout, and nobody took the image meanwhile.
    u = _user_image(db_session)
    acquire(db_session, "ds", "model", u.id, T0, 180)
    lease_id, later = _lapse(db_session)
    assert heartbeat(db_session, lease_id, later, 180) is True
    assert task_stats(db_session, "ds", "model")["leased"] == 1
    assert db_session.get(Lease, lease_id).expires_at == later + datetime.timedelta(seconds=180)


def test_heartbeat_does_not_revive_a_lease_on_a_taken_image(db_session):
    u = _user_image(db_session)
    db_session.add(User(id=50, username="other"))
    db_session.commit()
    acquire(db_session, "ds", "model", u.id, T0, 180)
    lease_id, later = _lapse(db_session)
    assert acquire(db_session, "ds", "model", 50, later, 180) == "100"
    assert heartbeat(db_session, lease_id, later, 180) is False
    assert db_session.query(Lease).filter(Lease.released_at.is_(None)).one().user_id == 50


def test_heartbeat_does_not_revive_a_lease_on_a_finished_image(db_session):
    u = _user_image(db_session)
    acquire(db_session, "ds", "model", u.id, T0, 180)
    lease_id, later = _lapse(db_session)
    db_session.get(Image, ("ds", "100")).approved = True
    db_session.commit()
    assert heartbeat(db_session, lease_id, later, 180) is False


def test_heartbeat_does_not_revive_a_released_lease(db_session):
    u = _user_image(db_session)
    acquire(db_session, "ds", "model", u.id, T0, 180)
    lease_id = db_session.query(Lease).one().id
    late = T0 + datetime.timedelta(seconds=500)      # past its expiry, unswept
    assert release(db_session, lease_id, late) is True
    assert heartbeat(db_session, lease_id, late, 180) is False


def test_heartbeat_on_a_deleted_image_says_so(db_session):
    u = _user_image(db_session)
    acquire(db_session, "ds", "model", u.id, T0, 180)
    db_session.get(Image, ("ds", "100")).deleted = True
    db_session.commit()
    assert heartbeat(db_session, db_session.query(Lease).one().id, T0, 180) is False


def test_resume_returns_the_image_the_user_already_holds(db_session):
    u = _user_image(db_session)
    db_session.add(User(id=50, username="other"))
    db_session.commit()
    acquire(db_session, "ds", "model", u.id, T0, 180)
    later = T0 + datetime.timedelta(seconds=60)
    assert resume(db_session, "ds", "model", u.id, later, 180) == "100"
    assert _lease_on(db_session, "100").expires_at == later + datetime.timedelta(seconds=180)
    assert resume(db_session, "ds", "all", u.id, later, 180) is None
    assert resume(db_session, "ds", "model", 50, later, 180) is None


# --- images taken ahead ----------------------------------------------------

def _three(session):
    """100 is open for user 1, who was given 200 ahead; 300 is free."""
    session.add_all([User(id=1, username="anna"), User(id=2, username="boris"),
                     *(Image(dataset="ds", stem=s, in_model_labeled=True)
                       for s in ("100", "200", "300"))])
    session.commit()
    assert acquire(session, "ds", "all", 1, T0, 180) == "100"
    assert acquire_ahead(session, "ds", "all", 1, T0, 180) == "200"


def _live(session):
    """{stem: (user, ahead)} of the leases that are not over."""
    session.expire_all()
    return {x.stem: (x.user_id, x.ahead) for x in
            session.query(Lease).filter(Lease.released_at.is_(None))}


def _lease_on(session, stem):
    return session.query(Lease).filter_by(stem=stem).order_by(Lease.id.desc()).first()


def test_heartbeat_keeps_the_image_ahead_too(db_session):
    _three(db_session)
    later = T0 + datetime.timedelta(seconds=100)
    acquire(db_session, "ds", "all", 2, T0, 180)
    assert acquire_ahead(db_session, "ds", "all", 2, T0, 180) is None
    assert heartbeat(db_session, _lease_on(db_session, "100").id, later, 180) is True
    assert sweep_expired(db_session, T0 + datetime.timedelta(seconds=200)) == 1
    assert _live(db_session) == {"100": (1, False), "200": (1, True)}


def test_release_gives_back_the_image_ahead_too(db_session):
    _three(db_session)
    acquire(db_session, "ds", "all", 2, T0, 180)
    assert release(db_session, _lease_on(db_session, "100").id, T0) is True
    assert _live(db_session) == {"300": (2, False)}


def test_resume_gives_the_open_image_not_the_one_ahead(db_session):
    _three(db_session)
    assert resume(db_session, "ds", "all", 1, T0, 180) == "100"
    for lease in db_session.query(Lease).filter_by(stem="100").order_by(Lease.id).all():
        release(db_session, lease.id, T0)
    acquire_ahead(db_session, "ds", "all", 1, T0, 180)
    assert resume(db_session, "ds", "all", 1, T0, 180) is None


def test_an_image_ahead_counts_as_todo(db_session):
    _three(db_session)
    stats = task_stats(db_session, "ds", "all")
    assert (stats["leased"], stats["todo"]) == (1, 2)
    assert held_by_others(db_session, "ds", "all", 2) == 1


def test_a_lapsed_image_ahead_is_free_again(db_session):
    _three(db_session)
    later = T0 + datetime.timedelta(seconds=200)
    assert sweep_expired(db_session, later) == 2
    assert acquire(db_session, "ds", "all", 1, later, 180) == "100"
    assert acquire_ahead(db_session, "ds", "all", 1, later, 180) == "200"
    # Expired, but the sweeper has not come round yet.
    later += datetime.timedelta(seconds=200)
    assert acquire(db_session, "ds", "all", 1, later, 180) == "200"
    assert _lease_on(db_session, "200").expires_at == later + datetime.timedelta(seconds=180)


def test_heartbeat_revives_a_lapsed_lease_over_one_ahead(db_session):
    _three(db_session)
    later = T0 + datetime.timedelta(seconds=200)
    sweep_expired(db_session, later)
    mine = _lease_on(db_session, "100").id
    for user in (2, 1):                 # somebody else's, and one's own from another tab
        assert acquire_ahead(db_session, "ds", "all", user, later, 180) == "100"
        assert heartbeat(db_session, mine, later, 180) is True
        assert _live(db_session)["100"] == (1, False)
        assert db_session.get(Lease, mine).released_at is None
        sweep_expired(db_session, later + datetime.timedelta(seconds=200))


# --- one image on two screens of the same user -----------------------------

def _twice(session, root, second):
    """User 1 has 100 open in a queue and then once more; the ids of both leases."""
    _two(session, root)
    acquire(session, "a", "all", 1, T0, 180)
    first = _lease_on(session, "100").id
    second(session, root)
    return first, _lease_on(session, "100").id


def _from_the_gallery(session, root):
    open_image(session, "a", root, "100", 1, T0, 180)


def _in_the_queue(session, root):
    assert resume(session, "a", "all", 1, T0, 180) == "100"


@pytest.mark.parametrize("second", [_from_the_gallery, _in_the_queue])
@pytest.mark.parametrize("leaves", [0, 1])
def test_leaving_one_screen_does_not_take_the_image_from_the_other(
        db_session, tmp_path, second, leaves):
    leases = _twice(db_session, tmp_path, second)
    stays = leases[1 - leaves]
    release(db_session, leases[leaves], T0)
    assert acquire(db_session, "a", "all", 2, T0, 180) == "200"         # not for a moment
    assert heartbeat(db_session, leases[leaves], T0, 180) is False
    assert heartbeat(db_session, stays, T0, 180) is True
    assert release(db_session, stays, T0) is True
    assert _live(db_session) == {"200": (2, False)}


@pytest.mark.parametrize("task", ["all", OPEN])
def test_a_decision_ends_both_screens(db_session, tmp_path, task):
    leases = _twice(db_session, tmp_path, _from_the_gallery)
    apply_action(db_session, "a", tmp_path, "100", task, 1, "keep", now=T0)
    assert [heartbeat(db_session, x, T0, 180) for x in leases] == [False, False]
    assert _live(db_session) == {}


# --- a lapsed lease on an image that was reviewed before -------------------

LATER = T0 + datetime.timedelta(seconds=500)


def _reviewed_and_open(session, root):
    """User 1 opened the reviewed image 100, and their lease lapsed."""
    _two(session, root)
    apply_action(session, "a", root, "100", "all", 1, "keep", now=T0)
    lease_id = give(session, session.get(Image, ("a", "100")), OPEN, 1, T0, 180)
    session.commit()
    sweep_expired(session, LATER)
    return lease_id


def test_heartbeat_revives_a_lease_on_a_reviewed_image(db_session, tmp_path):
    lease_id = _reviewed_and_open(db_session, tmp_path)
    assert heartbeat(db_session, lease_id, LATER, 180) is True


@pytest.mark.parametrize("action", ["keep", "clear", "unsure"])
def test_heartbeat_does_not_revive_it_after_a_decision(db_session, tmp_path, action):
    lease_id = _reviewed_and_open(db_session, tmp_path)
    give(db_session, db_session.get(Image, ("a", "100")), OPEN, 2, LATER, 180)
    apply_action(db_session, "a", tmp_path, "100", OPEN, 2, action, now=LATER)
    assert heartbeat(db_session, lease_id, LATER, 180) is False


def test_heartbeat_does_not_revive_it_after_an_undo(db_session, tmp_path):
    lease_id = _reviewed_and_open(db_session, tmp_path)
    _img, undone, _action = undo_last(db_session, "a", tmp_path, "all", 1, None, LATER, 180)
    # Not even while the same user has it open again: this tab shows the old state.
    assert heartbeat(db_session, lease_id, LATER, 180) is False
    release(db_session, undone, LATER)
    assert heartbeat(db_session, lease_id, LATER, 180) is False


def test_heartbeat_revives_the_lease_that_an_undo_gave(db_session, tmp_path):
    _two(db_session, tmp_path)
    apply_action(db_session, "a", tmp_path, "100", "all", 1, "clear", now=T0)
    _img, lease_id, _action = undo_last(db_session, "a", tmp_path, "all", 1, None, T0, 180)
    sweep_expired(db_session, LATER)
    assert heartbeat(db_session, lease_id, LATER, 180) is True


def test_a_lease_begins_when_it_is_given(db_session, tmp_path):
    # Not when its transaction did: that may have waited for the image while
    # somebody decided about it, and the user saw the result of that.
    _two(db_session, tmp_path)
    db_session.execute(select(1))
    engine = make_engine(TEST_DB)
    with make_session_factory(engine)() as other:
        apply_action(other, "a", tmp_path, "100", "all", 2, "unsure", now=T0)
    engine.dispose()
    lease_id = give(db_session, lock_image(db_session, "a", "100"), "unsure", 1, T0, 180)
    db_session.commit()
    sweep_expired(db_session, LATER)
    assert heartbeat(db_session, lease_id, LATER, 180) is True


def test_resume_gives_a_reviewed_image_that_an_undo_brought_back(db_session, tmp_path):
    _two(db_session, tmp_path)
    apply_action(db_session, "a", tmp_path, "100", "all", 1, "keep", now=T0)
    open_image(db_session, "a", tmp_path, "100", 1, T0, 180)
    apply_action(db_session, "a", tmp_path, "100", OPEN, 1, "clear", now=T0)
    undo_last(db_session, "a", tmp_path, "all", 1, None, T0, 180)
    assert resume(db_session, "a", "all", 1, T0, 180) == "100"
