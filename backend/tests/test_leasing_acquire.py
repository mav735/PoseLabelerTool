import datetime
import threading
import pytest
from app import leasing
from app.db import make_engine, make_session_factory
from app.models import Image, User, Lease
from app.actions import open_image
from app.leasing import Refused, acquire, acquire_ahead, task_filter
from tests.conftest import TEST_DB

NOW = datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc)


def _seed(session):
    u = User(username="u1")
    session.add(u)
    session.add_all([
        Image(dataset="ds", stem="100", in_bad_labels=True, in_model_labeled=True),
        Image(dataset="ds", stem="200", in_model_labeled=True),
        Image(dataset="ds", stem="300", approved=True, in_model_labeled=True),
        Image(dataset="ds", stem="400", deleted=True, in_model_labeled=True),
    ])
    session.commit()
    return u


def test_task_filter_unknown_raises():
    with pytest.raises(ValueError):
        task_filter("nope")


def test_acquire_returns_lowest_eligible(db_session):
    u = _seed(db_session)
    stem = acquire(db_session, "ds", "model", u.id, NOW, 180)
    assert stem == "100"
    lease = db_session.query(Lease).filter_by(stem="100").one()
    assert lease.released_at is None
    assert (lease.task, lease.ahead) == ("model", False)


def test_acquire_excludes_approved_and_deleted(db_session):
    u = _seed(db_session)
    got = []
    while True:
        s = acquire(db_session, "ds", "model", u.id, NOW, 180)
        if s is None:
            break
        got.append(s)
    assert got == ["100", "200"]  # 300 approved, 400 deleted


def test_acquire_excludes_globally_leased_across_tasks(db_session):
    u = _seed(db_session)
    first = acquire(db_session, "ds", "all", u.id, NOW, 180)
    assert first == "100"
    second = acquire(db_session, "ds", "model", u.id, NOW, 180)
    assert second == "200"  # 100 already leased under "all" → excluded from "model" too


def test_acquire_empty_pool_returns_none(db_session):
    u = _seed(db_session)
    assert acquire(db_session, "ds", "all", u.id, NOW, 180) == "100"
    assert acquire(db_session, "ds", "all", u.id, NOW, 180) == "200"
    assert acquire(db_session, "ds", "all", u.id, NOW, 180) is None


def test_acquire_is_scoped_to_dataset(db_session):
    now = datetime.datetime.now(datetime.timezone.utc)
    db_session.add_all([
        Image(dataset="a", stem="100"),
        Image(dataset="b", stem="100"),
        User(id=1, username="u"),
    ])
    db_session.commit()
    got_a = acquire(db_session, "a", "all", 1, now, 180)
    got_b = acquire(db_session, "b", "all", 1, now, 180)
    assert got_a == "100"
    assert got_b == "100"


def test_acquire_ignores_other_datasets_when_empty(db_session):
    now = datetime.datetime.now(datetime.timezone.utc)
    db_session.add_all([Image(dataset="a", stem="100"), User(id=1, username="u")])
    db_session.commit()
    assert acquire(db_session, "b", "all", 1, now, 180) is None


def test_the_task_literal_matches_leasing_tasks():
    """Two copies of one fact; this is what stops them drifting apart."""
    from typing import get_args
    from app.schemas import Task
    from app.leasing import TASKS
    assert set(get_args(Task)) == set(TASKS)


def test_disputed_first(db_session):
    u = User(username="u1")
    db_session.add(u)
    db_session.add_all([
        Image(dataset="ds", stem=stem, in_bad_labels=True, flag_score=score)
        for stem, score in (("100", 0.4), ("200", None), ("300", 0.9), ("400", 0.9))])
    db_session.add(Image(dataset="ds", stem="050"))              # nothing against this one
    db_session.commit()
    assert [acquire(db_session, "ds", "all", u.id, NOW, 180, "disputed") for _ in range(6)] == [
        "300", "400", "100", "050", "200", None]


def test_acquire_retries_when_the_image_was_leased_after_its_query(db_session, monkeypatch):
    # The query runs on a snapshot. Somebody else can lease the image between
    # that snapshot and the lock, and the insert then hits the unique index.
    u = _seed(db_session)
    real, calls = leasing.give, []

    def beaten_once(*args):
        calls.append(args[1].stem)
        return None if len(calls) == 1 else real(*args)

    monkeypatch.setattr(leasing, "give", beaten_once)
    assert acquire(db_session, "ds", "all", u.id, NOW, 180) == "100"
    assert calls == ["100", "100"]


def test_give_refuses_an_image_that_is_leased(db_session):
    u = _seed(db_session)
    img = db_session.get(Image, ("ds", "100"))
    assert leasing.give(db_session, img, "all", u.id, NOW, 180) is not None
    assert leasing.give(db_session, img, "all", u.id, NOW, 180) is None      # no exception


def test_acquire_waits_for_locked_rows_when_nothing_else_is_left(db_session):
    # A scan or an undo holds the last image for a moment. Answering "nothing
    # left" would send the user away from work that is still there.
    u = User(username="u1")
    db_session.add_all([u, Image(dataset="ds", stem="100")])
    db_session.commit()
    engine = make_engine(TEST_DB)
    other = make_session_factory(engine)()
    leasing.lock_image(other, "ds", "100")
    threading.Timer(0.5, other.rollback).start()
    try:
        assert acquire(db_session, "ds", "all", u.id, NOW, 180) == "100"
    finally:
        other.close()
        engine.dispose()


# --- questions -------------------------------------------------------------

def _ask(stem, user, minute=0, **more):
    return Image(dataset="ds", stem=stem, question="?", asked_by=user,
                 asked_at=NOW + datetime.timedelta(minutes=minute), **more)


def _users(session, *images):
    session.add_all([User(id=1, username="anna"), User(id=2, username="boris"),
                     User(id=3, username="vera")])
    session.flush()
    session.add_all(images)
    session.commit()


def _all(session, *args):
    return list(iter(lambda: acquire(session, "ds", *args), None))


def test_an_image_with_a_question_is_only_in_its_own_queue(db_session):
    _users(db_session, _ask("100", 2, in_model_labeled=True), _ask("200", 2, approved=True),
           _ask("300", 2, deleted=True), Image(dataset="ds", stem="400", in_model_labeled=True))
    assert _all(db_session, "model", 1, NOW, 180) == ["400"]
    assert _all(db_session, "all", 1, NOW, 180) == []
    assert _all(db_session, "unsure", 1, NOW, 180) == ["100", "200"]


def test_ones_own_questions_come_last_and_the_latest_at_the_end(db_session):
    _users(db_session, _ask("100", 1, minute=9), _ask("200", 1, minute=3), _ask("300", 2),
           _ask("400", 3, flag_score=0.5))
    assert _all(db_session, "unsure", 1, NOW, 180, "disputed") == ["400", "300", "200", "100"]


# --- images taken ahead ----------------------------------------------------

def _images(*stems, **more):
    return [Image(dataset="ds", stem=s, **more) for s in stems]


def _ahead(session, user=1, task="all", order="name"):
    return acquire_ahead(session, "ds", task, user, NOW, 180, order)


def _next(session, user=1, task="all", order="name"):
    return acquire(session, "ds", task, user, NOW, 180, order)


def _live(session):
    """{stem: (user, ahead)} of the leases that are not over."""
    session.expire_all()
    return {x.stem: (x.user_id, x.ahead) for x in
            session.query(Lease).filter(Lease.released_at.is_(None))}


def test_the_image_ahead_is_the_next_one(db_session):
    _users(db_session, *_images("100", "200", "300"))
    assert (_next(db_session), _ahead(db_session)) == ("100", "200")
    assert _live(db_session) == {"100": (1, False), "200": (1, True)}
    db_session.add(Image(dataset="ds", stem="050"))     # its picture is fetched already
    db_session.commit()
    assert _next(db_session) == "200"
    assert _live(db_session)["200"] == (1, False)
    assert _ahead(db_session) == "050"


def test_only_one_image_ahead(db_session):
    _users(db_session, *_images("100", "200", in_model_labeled=True), *_images("300"))
    _ahead(db_session, task="model")
    _next(db_session, user=2, task="model")             # 200
    assert _ahead(db_session) == "100"
    assert _live(db_session) == {"100": (1, True), "200": (2, False)}


@pytest.mark.parametrize("queue, expected, ahead", [
    ({"order": "disputed"}, "300", "100"), ({"task": "model"}, "200", None)])
def test_another_queue_takes_a_fresh_image(db_session, queue, expected, ahead):
    _users(db_session, *_images("100"), *_images("200", in_model_labeled=True),
           *_images("300", flag_score=0.9), *_images("400"))
    db_session.get(Image, ("ds", "100")).flag_score = 0.1
    db_session.commit()
    assert _ahead(db_session) == "100"
    assert _next(db_session, **queue) == expected
    assert _ahead(db_session, **queue) == ahead
    assert {s for s, (_user, is_ahead) in _live(db_session).items() if is_ahead} == {ahead} - {None}


def test_an_image_ahead_that_left_the_queue_is_not_handed_out(db_session):
    # Say, a scan found it in a list that somebody edited by hand.
    _users(db_session, *_images("100", "200", "300"))
    _next(db_session), _ahead(db_session)
    db_session.get(Image, ("ds", "200")).approved = True
    db_session.commit()
    assert _next(db_session) == "300"


def test_nobody_waits_for_an_image_that_is_only_held_ahead(db_session):
    _users(db_session, *_images("100", "200", "300"))
    _next(db_session), _ahead(db_session)
    assert _next(db_session, user=2) == "300"           # a free one, while there is one
    assert _ahead(db_session, user=2) is None           # but nothing is worth taking ahead
    assert _live(db_session)["200"] == (1, True)
    assert _next(db_session, user=3) == "200"
    assert _next(db_session, user=1) is None
    assert _live(db_session) == {"100": (1, False), "300": (2, False), "200": (3, False)}


def test_an_image_ahead_is_not_in_the_way_of_ones_own_other_queue(db_session):
    _users(db_session, *_images("100", "200", in_model_labeled=True))
    _next(db_session), _ahead(db_session)
    assert _next(db_session, task="model") == "200"


# --- the same with everybody at once ---------------------------------------

@pytest.fixture()
def at_once(db_session):
    """Run functions at the same moment, each in a thread with its own session."""
    engine = make_engine(TEST_DB)
    factory = make_session_factory(engine)

    def run(*calls):
        barrier, out = threading.Barrier(len(calls)), [None] * len(calls)

        def one(i, call):
            with factory() as session:
                session.connection()
                barrier.wait()
                try:
                    out[i] = call(session)
                except Exception as e:
                    out[i] = e

        threads = [threading.Thread(target=one, args=(i, c)) for i, c in enumerate(calls)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=30)
            assert not t.is_alive()
        return out

    yield run
    engine.dispose()


def _fresh(session, *stems):
    session.query(Lease).delete()
    session.query(Image).delete()
    session.add_all(_images(*stems))
    session.commit()


def test_an_image_ahead_goes_to_its_owner_or_to_one_other(db_session, at_once):
    _users(db_session)
    for _ in range(25):
        _fresh(db_session, "200")
        assert _ahead(db_session) == "200"
        got = at_once(*(lambda s, u=u: _next(s, user=u) for u in (1, 2, 3)))
        assert sorted(got, key=str) == ["200", None, None]
        (user, ahead), = _live(db_session).values()
        assert got[user - 1] == "200" and not ahead


def test_two_tabs_of_one_user_get_different_images(db_session, at_once):
    _users(db_session)
    for _ in range(25):
        _fresh(db_session, "200", "300")
        _ahead(db_session)
        assert sorted(at_once(_next, _next)) == ["200", "300"]
        got = at_once(_ahead, _ahead, _next)
        assert got == [None] * 3


def test_opening_an_image_while_its_owner_moves_on_to_it(db_session, at_once, tmp_path):
    (tmp_path / "images").mkdir()
    (tmp_path / "images" / "200.jpg").write_bytes(b"")
    _users(db_session)
    for _ in range(25):
        _fresh(db_session, "200")
        _ahead(db_session)
        mine, opened = at_once(
            _next, lambda s: open_image(s, "ds", tmp_path, "200", 2, NOW, 180)[1])
        if mine is None:
            assert _live(db_session) == {"200": (2, False)}
        else:
            assert mine == "200"
            assert isinstance(opened, Refused) and "anna is working" in str(opened)
            assert _live(db_session) == {"200": (1, False)}


def test_everybody_gets_an_image_while_there_are_enough(db_session, at_once):
    # Everybody holds one ahead, and nobody may be told that nothing is left.
    _users(db_session, *(User(id=n, username=f"u{n}") for n in range(4, 11)))
    for _ in range(10):
        _fresh(db_session, *(str(n) for n in range(100, 110)))
        for user in range(1, 11):
            _ahead(db_session, user=user)
        got = at_once(*(lambda s, u=u: _next(s, user=u) for u in range(1, 11)))
        assert sorted(got) == [str(n) for n in range(100, 110)]


def test_taking_an_image_ahead_never_waits(db_session):
    _users(db_session, *_images("100", "200"))
    assert _ahead(db_session) == "100"
    engine = make_engine(TEST_DB)
    other = make_session_factory(engine)()
    try:
        leasing.lock_image(other, "ds", "200")
        other.query(Lease).with_for_update().all()
        assert _ahead(db_session) is None
    finally:
        other.close()
        engine.dispose()
