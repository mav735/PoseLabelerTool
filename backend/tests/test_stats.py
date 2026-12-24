import datetime
import pytest
from app.leasing import acquire, acquire_ahead, task_stats
from app.models import Image, Lease, User


def test_task_stats_counts(db_session):
    """task_stats returns correct total/done/leased/todo breakdown."""
    user = User(username="stats_tester")
    db_session.add(user)
    db_session.flush()

    now = datetime.datetime.now(datetime.timezone.utc)

    # img1: done (approved)
    db_session.add(Image(dataset="ds", stem="s001", in_model_labeled=True, approved=True, deleted=False))
    # img2: active lease → leased
    db_session.add(Image(dataset="ds", stem="s002", in_model_labeled=True, approved=False, deleted=False))
    # img3: no lease, not approved → todo
    db_session.add(Image(dataset="ds", stem="s003", in_model_labeled=True, approved=False, deleted=False))
    # img4: deleted → excluded
    db_session.add(Image(dataset="ds", stem="s004", in_model_labeled=True, approved=False, deleted=True))
    # img5: not in task filter (in_model_labeled=False) → excluded
    db_session.add(Image(dataset="ds", stem="s005", in_model_labeled=False, approved=False, deleted=False))
    db_session.flush()

    db_session.add(Lease(
        dataset="ds", stem="s002", task="model", user_id=user.id,
        expires_at=now + datetime.timedelta(seconds=30),
    ))
    db_session.commit()

    result = task_stats(db_session, "ds", "model")

    assert result["total"] == 3
    assert result["done"] == 1
    assert result["leased"] == 1
    assert result["todo"] == 1
    assert result["total"] == result["done"] + result["leased"] + result["todo"]


def test_task_stats_all_task(db_session):
    """'all' task counts every non-deleted image."""
    db_session.add(Image(dataset="ds", stem="a001", in_model_labeled=False, in_bad_labels=False, approved=False, deleted=False))
    db_session.add(Image(dataset="ds", stem="a002", in_model_labeled=False, in_bad_labels=False, approved=True,  deleted=False))
    db_session.add(Image(dataset="ds", stem="a003", in_model_labeled=False, in_bad_labels=False, approved=False, deleted=True))
    db_session.commit()

    result = task_stats(db_session, "ds", "all")

    assert result["total"] == 2
    assert result["done"] == 1
    assert result["leased"] == 0
    assert result["todo"] == 1


def test_task_stats_ignores_leases_in_other_datasets(db_session):
    now = datetime.datetime.now(datetime.timezone.utc)
    db_session.add_all([
        Image(dataset="a", stem="100"),
        Image(dataset="b", stem="100"),
        User(id=1, username="u"),
    ])
    db_session.commit()
    assert acquire(db_session, "a", "all", 1, now, 180) == "100"

    stats_b = task_stats(db_session, "b", "all")
    assert stats_b["leased"] == 0
    assert stats_b["todo"] == 1

    stats_a = task_stats(db_session, "a", "all")
    assert stats_a["leased"] == 1
    assert stats_a["todo"] == 0


def test_task_stats_count_every_image_once(db_session):
    """Questions are apart from the rest, reviewed or not; an image that is only
    held ahead is still to do."""
    now = datetime.datetime.now(datetime.timezone.utc)
    db_session.add(User(id=1, username="u"))
    db_session.flush()
    asked = {"question": "", "asked_by": 1, "asked_at": now}
    db_session.add_all([
        Image(dataset="ds", stem="100", in_bad_labels=True),
        Image(dataset="ds", stem="200", in_bad_labels=True),
        Image(dataset="ds", stem="300", in_bad_labels=True, approved=True),
        Image(dataset="ds", stem="400", in_bad_labels=True, **asked),
        Image(dataset="ds", stem="500", approved=True, **asked),
        Image(dataset="ds", stem="600", deleted=True, **asked),
        Image(dataset="ds", stem="700"), Image(dataset="ds", stem="800")])
    db_session.commit()
    assert acquire(db_session, "ds", "all", 1, now, 180) == "100"
    assert acquire_ahead(db_session, "ds", "all", 1, now, 180) == "200"
    assert acquire(db_session, "ds", "unsure", 1, now, 180) == "400"
    assert task_stats(db_session, "ds", "all") == {
        "total": 7, "done": 1, "leased": 1, "todo": 3, "unsure": 2, "disputed": 1}
    assert task_stats(db_session, "ds", "unsure") == {
        "total": 2, "done": 0, "leased": 1, "todo": 1, "unsure": 2, "disputed": 0}
    assert task_stats(db_session, "ds", "model") == dict.fromkeys(
        ("total", "done", "leased", "todo", "unsure", "disputed"), 0)
