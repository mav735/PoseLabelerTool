import datetime
import threading
import pytest
from app import leasing
from app.db import make_engine, make_session_factory
from app.models import Image, User, Lease
from app.leasing import acquire, task_filter
from tests.conftest import TEST_DB

NOW = datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc)


def _seed(session):
    u = User(username="u1")
    session.add(u)
    session.add_all([
        Image(dataset="ds", stem="100", in_bad_labels=True, in_model_labeled=True),
        Image(dataset="ds", stem="200", in_model_labeled=True),
        Image(dataset="ds", stem="300", approved=True, in_bad_labels=True),
        Image(dataset="ds", stem="400", deleted=True, in_bad_labels=True),
    ])
    session.commit()
    return u


def test_task_filter_unknown_raises():
    with pytest.raises(ValueError):
        task_filter("nope")


def test_acquire_bad_returns_lowest_eligible(db_session):
    u = _seed(db_session)
    stem = acquire(db_session, "ds", "bad", u.id, NOW, 180)
    assert stem == "100"
    lease = db_session.query(Lease).filter_by(stem="100").one()
    assert lease.released_at is None
    assert lease.task == "bad"


def test_acquire_excludes_approved_and_deleted(db_session):
    u = _seed(db_session)
    got = []
    while True:
        s = acquire(db_session, "ds", "bad", u.id, NOW, 180)
        if s is None:
            break
        got.append(s)
    assert got == ["100"]  # 300 approved, 400 deleted excluded; 200 not in bad


def test_acquire_excludes_globally_leased_across_tasks(db_session):
    u = _seed(db_session)
    first = acquire(db_session, "ds", "all", u.id, NOW, 180)
    assert first == "100"
    second = acquire(db_session, "ds", "bad", u.id, NOW, 180)
    assert second is None  # 100 already leased under "all" → excluded from "bad" too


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


def test_bad_task_hands_out_the_worst_first(db_session):
    u = User(username="u1")
    db_session.add(u)
    db_session.add_all([
        Image(dataset="ds", stem=stem, in_bad_labels=True, flag_score=score)
        for stem, score in (("100", 0.4), ("200", None), ("300", 0.9), ("400", 0.9))])
    db_session.commit()
    assert [acquire(db_session, "ds", "bad", u.id, NOW, 180) for _ in range(4)] == [
        "300", "400", "100", "200"]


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
