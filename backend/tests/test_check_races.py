"""Second looks while others work on the same image at the same moment."""
import threading
import time

import pytest
from sqlalchemy import text

from app import checks, dedup_queue, fswriter
from app.actions import apply_action, open_image, settle, undo_last
from app.dataset import scan
from app.leasing import (OPEN, Refused, acquire, acquire_ahead, heartbeat, lock_image, release,
                         resume)
from app.models import Check, DedupPair, Image, Lease, Review
from tests.test_actions import _files
from tests.test_checks import ANNA, BORIS, T0, VERA, room  # noqa: F401
from tests.test_leasing_acquire import at_once  # noqa: F401

ROUNDS = 20
ARGS = (T0, 180)


def _next(user):
    return lambda s: acquire(s, "a", "all", user, *ARGS)


def _ahead(user):
    return lambda s: acquire_ahead(s, "a", "all", user, *ARGS)


def _act(root, user, action, task="all", stem="100"):
    return lambda s: apply_action(s, "a", root, stem, task, user, action, [], T0)


def _undo(root, user, task="all"):
    return lambda s: undo_last(s, "a", root, task, user, None, *ARGS)[1]


def _open(root, user, stem="100"):
    return lambda s: open_image(s, "a", root, stem, user, *ARGS)[1]


def _edit(root, user, action):
    def run(s):
        _open(root, user)(s)
        _act(root, user, action, task=OPEN)(s)
    return run


def _settle(root, check_id, user, choice):
    return lambda s: settle(s, root, check_id, user, choice, T0)


@pytest.fixture
def rounds(room):  # noqa: F811
    """Every round starts from the same files and an empty history."""
    files = _files(room.root)

    def begin():
        for _ in range(ROUNDS):
            room.s.rollback()
            room.s.query(Lease).delete()
            room.s.query(Check).delete()
            room.s.query(Review).delete()
            room.s.query(DedupPair).delete()
            fswriter.purge_trash(room.root)
            (room.root / "reviewed_keep.txt").unlink(missing_ok=True)
            for path, data in files.items():
                (room.root / path).write_bytes(data)
            room.s.commit()
            scan(room.s, "a", room.root)
            room.s.expire_all()
            yield room
            _sound(room)
    return begin


def _sound(room):  # noqa: F811
    """What holds at any time, whoever was first."""
    room.s.rollback()
    room.s.expire_all()
    live = room.s.query(Lease).filter(Lease.released_at.is_(None)).all()
    assert len({x.stem for x in live}) == len(live)
    for check in room.s.query(Check):
        first = room.s.get(Review, check.review_id)
        answer = check.answer_id and room.s.get(Review, check.answer_id)
        if check.status in ("open", "disputed"):
            assert first.undone_at is None
            later = room.s.query(Review).filter(
                Review.stem == check.stem, Review.id > first.id, Review.undone_at.is_(None),
                ~Review.second_look).count()
            assert later == 0
        assert (check.answer_id is None) == (check.status == "open") or check.status == "void"
        assert answer is None or answer.user_id != first.user_id
        assert (check.settled_by is not None) == (check.status == "settled")
        for lease in live:
            if lease.check_id == check.id:
                assert check.status == "open" and lease.user_id != first.user_id


def _label(room):  # noqa: F811
    return (room.root / "labels" / "100.txt").read_bytes()


def test_the_same_second_look_wanted_by_two(room, rounds, at_once):  # noqa: F811
    for _ in rounds():
        room.act(ANNA, "keep")
        room.act(ANNA, "keep", stem="200")
        got = at_once(_next(BORIS), _next(BORIS), _next(VERA), _next(ANNA))
        assert got[3] is None and sorted(got[:3], key=str) == ["100", "200", None]
        assert at_once(_next(VERA), _next(BORIS)) == [None, None]


def test_a_check_that_ends_while_somebody_waits_for_the_image(room, at_once):  # noqa: F811
    room.act(VERA, "drop", stem="200")
    room.act(ANNA, "keep")
    locked = threading.Event()

    def end(s):
        img = lock_image(s, "a", "100")
        locked.set()
        waiting = text("SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() "
                       "AND wait_event_type = 'Lock'")
        for _ in range(500):
            if s.scalar(waiting):
                break
            time.sleep(0.01)
        else:
            raise AssertionError("nobody waits for the image")
        checks.void(s, img, T0)
        s.commit()

    def want(s):
        locked.wait()
        return _next(BORIS)(s)

    assert at_once(end, want) == [None, None]
    assert room.lease() is None
    _sound(room)


def test_a_second_look_taken_ahead_goes_to_one_person(room, rounds, at_once):  # noqa: F811
    for _ in rounds():
        room.act(ANNA, "keep")
        room.act(ANNA, "keep", stem="200")
        assert room.next(BORIS) == "100" and room.ahead(BORIS) == "200"
        room.act(BORIS, "keep")
        got = at_once(_next(BORIS), _next(VERA), _next(ANNA))
        # Vera may take the other one, or the one that is only held ahead.
        assert got[2] is None and sorted(got[:2], key=str) in (["200", None], ["200", "None"])
        lease = room.lease("200")
        assert not lease.ahead and got[lease.user_id - 2] == "200"


def test_the_first_undoes_while_the_second_answers(room, rounds, at_once):  # noqa: F811
    for _ in rounds():
        old = _label(room)
        room.look(action="clear")
        undone, answered = at_once(_undo(room.root, ANNA), _act(room.root, BORIS, "keep"))
        assert isinstance(undone, int)                  # never refused
        assert answered is None or str(answered) == "this image was already reviewed"
        assert room.status() == "void" and _label(room) == old
        assert (room.lease().user_id, room.lease().check_id) == (ANNA, None)
        assert room.s.query(Review).filter_by(user_id=BORIS).count() == (answered is None)


def test_the_first_undoes_while_the_second_gets_it(room, rounds, at_once):  # noqa: F811
    for _ in rounds():
        room.act(ANNA, "keep")
        room.act(ANNA, "keep", stem="200")
        undone, got, ahead = at_once(_undo(room.root, ANNA), _next(BORIS), _ahead(VERA))
        assert isinstance(undone, int) and not isinstance(got, Exception), got
        assert (room.lease("200").user_id, room.lease("200").check_id) == (ANNA, None)
        assert got in ("100", "200", None) and ahead in ("100", "200", None)


def test_an_edit_from_the_gallery_while_the_second_answers(room, rounds, at_once):  # noqa: F811
    for _ in rounds():
        lease_id = room.look()
        edited, answered, beat = at_once(
            _edit(room.root, VERA, "clear"), _act(room.root, BORIS, "drop"),
            lambda s: heartbeat(s, lease_id, *ARGS))
        assert edited is None and _label(room) == b""
        assert (answered is None or isinstance(answered, Refused)) and beat in (True, False)
        assert room.status() == "void"
        assert room.lease() is None and not room.s.get(Image, ("a", "100")).deleted


def test_opening_the_image_while_the_second_answers_or_reloads(room, rounds, at_once):  # noqa: F811
    for _ in rounds():
        room.look()
        opened, _again, answered = at_once(
            _open(room.root, VERA), lambda s: resume(s, "a", "all", BORIS, *ARGS),
            _act(room.root, BORIS, "clear"))
        assert isinstance(opened, int) and room.lease().id == opened
        assert room.status() == ("disputed" if answered is None else "open")
        assert _label(room) != b""


def test_a_duplicate_deleted_while_the_second_answers(room, rounds, at_once):  # noqa: F811
    for _ in rounds():
        room.act(ANNA, "keep", stem="200")
        assert room.next(BORIS) == "200"
        room.s.add(DedupPair(dataset="a", keeper_stem="100", dup_stem="200", diff=0, pool="all"))
        room.s.commit()
        pair = dedup_queue.next_pair(room.s, room.root, "a", ANNA, *ARGS)
        action = "delete" if pair["dup"] == "200" else "delete_keeper"
        deleted, answered, got = at_once(
            lambda s: dedup_queue.resolve(s, room.root, s.get(DedupPair, pair["id"]), ANNA, action, T0),
            _act(room.root, BORIS, "clear", stem="200"), _next(VERA))
        assert (deleted, got) == ("200", "100")
        assert answered is None or isinstance(answered, Refused)
        assert room.status() == "void" and room.lease("200") is None
        assert fswriter.list_trash(room.root) == ["200"]


def _dispute(room):  # noqa: F811
    room.look()
    room.act(BORIS, "clear")
    return room.check().id


def test_settle_against_open(room, rounds, at_once):  # noqa: F811
    for _ in rounds():
        check_id = _dispute(room)
        settled, opened = at_once(_settle(room.root, check_id, VERA, "second"), _open(room.root, ANNA))
        assert isinstance(opened, int) and room.lease().id == opened
        if settled is None:
            assert room.status() == "settled" and _label(room) == b""
        else:
            assert str(settled) == "anna is working on this image now"
            assert room.status() == "disputed" and _label(room) != b""


def test_two_people_settle_at_once(room, rounds, at_once):  # noqa: F811
    for _ in rounds():
        check_id = _dispute(room)
        got = at_once(_settle(room.root, check_id, VERA, "second"),
                      _settle(room.root, check_id, ANNA, "first"))
        assert [g is None for g in got].count(True) == 1
        assert all(g is None or "settled already" in str(g) for g in got)
        assert room.status() == "settled" and (_label(room) == b"") == (got[0] is None)


def test_settle_while_the_answers_are_taken_back(room, rounds, at_once):  # noqa: F811
    for _ in rounds():
        old = _label(room)
        check_id = _dispute(room)
        settled, first, second = at_once(
            _settle(room.root, check_id, VERA, "second"), _undo(room.root, ANNA),
            _undo(room.root, BORIS))
        assert all(g is None or isinstance(g, (int, Refused)) for g in (settled, first, second))
        status = room.status()
        if settled is None:
            assert status == "settled" and _label(room) == b""
        elif isinstance(first, int):
            assert status == "void" and _label(room) == old
            assert room.lease().user_id == ANNA and room.lease().check_id is None
        else:
            assert status == "open" and room.lease().check_id == check_id


def test_an_undone_settling_against_a_new_one(room, rounds, at_once):  # noqa: F811
    for _ in rounds():
        old = _label(room)
        check_id = _dispute(room)
        room.settle(VERA, "second")
        undone, settled = at_once(_undo(room.root, VERA, OPEN), _settle(room.root, check_id, ANNA, "first"))
        assert isinstance(undone, int) and isinstance(settled, Refused)
        assert room.status() == "disputed" and _label(room) == old
        assert release(room.s, room.lease().id, T0)
