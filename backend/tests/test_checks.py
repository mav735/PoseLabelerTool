"""Second looks: who gets them, that they change nothing, and how they end."""
import datetime

import pytest

from app import checks, dedup_queue, fswriter, gallery, leasing
from app.actions import apply_action, open_image, restore_image, settle, undo_last
from app.dataset import scan
from app.labels import NUM_KPTS, in_pixels
from app.leasing import OPEN, Refused, acquire, acquire_ahead, heartbeat, release, sweep_expired
from app.models import Check, DatasetSettings, DedupPair, Image, Lease, Review, User
from tests.test_actions import _files, _line, _question, _row_of, _submitted, _two

T0 = datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc)
LATER = T0 + datetime.timedelta(seconds=500)
ANNA, BORIS, VERA = 1, 2, 3


# --- comparing -------------------------------------------------------------

W, H = 1000, 500


def _person(cx=500, cy=250, w=100, h=200, **points):
    """A row in pixels: all points in the middle, but for k3=(x, y, v)."""
    pts = [points.get(f"k{k}", (cx, cy, 2)) for k in range(NUM_KPTS)]
    return " ".join(map(str, [0, cx / W, cy / H, w / W, h / H,
                              *(v for x, y, vis in pts for v in (x / W, y / H, vis))]))


def _compare(first, second):
    return checks.compare(*("\n".join(rows).encode() for rows in (first, second)), W, H)


def test_the_same_labels_do_not_differ():
    people = [_person(), _person(cx=100, k3=(0, 0, 0))]
    compared = [2] * NUM_KPTS
    compared[3] = 1                         # nobody has it on the other one
    assert _compare(people, people) == {"missing": [], "extra": [], "points": [], "compared": compared}
    assert checks.compare(None, b"", W, H) == checks.compare(b"", None, W, H) == {
        "missing": [], "extra": [], "points": [], "compared": [0] * NUM_KPTS}


@pytest.mark.parametrize("size, off, differs", [
    (200, 19.9, False), (200, 20.1, True),              # a tenth of the longer side
    (20, 3.9, False), (20, 4.1, True)])                 # but no less than 4 px
def test_a_point_differs_when_it_is_far_away(size, off, differs):
    found = _compare([_person(w=size / 2, h=size)], [_person(w=size / 2, h=size, k7=(500 + off, 250, 1))])
    assert found["points"] == ([{"first": 0, "second": 0, "k": 7,
                                 "d": pytest.approx(off / size, abs=1e-3)}] if differs else [])
    assert found["compared"] == [1] * NUM_KPTS


def test_the_size_that_counts_is_that_of_the_first_person():
    small, large = _person(w=100, h=100), _person(w=100, h=180, k0=(500, 265, 2))
    assert _compare([small], [large])["points"][0]["d"] == 0.15
    assert _compare([large], [small])["points"] == []


def test_a_point_that_only_one_of_them_has_differs():
    found = _compare([_person(k1=(0, 0, 0), k2=(500, 250, 1))], [_person(k4=(0, 0, 0))])
    assert found["points"] == [{"first": 0, "second": 0, "k": k, "d": None} for k in (1, 4)]
    assert found["compared"] == [1] * NUM_KPTS


def test_people_are_places_among_those_that_can_be_read():
    a, b, c = _person(cx=100), _person(cx=400), _person(cx=800)
    found = _compare(["0 broken", a, b], [c, "0 broken", b])
    assert (found["missing"], found["extra"], found["points"]) == ([0], [0], [])


def test_the_best_overlap_wins():
    # The first of these overlaps with both, but more with the second.
    left, right = _person(cx=500), _person(cx=530)
    found = _compare([left, right], [right, left])
    assert found == {"missing": [], "extra": [], "points": [], "compared": [2] * NUM_KPTS}
    found = _compare([_person(cx=520)], [left, right])
    assert (found["missing"], found["extra"]) == ([], [0])
    assert _compare([left], [_person(cx=560)])["missing"] == [0]        # IoU 0.25


def test_a_box_without_a_size_matches_itself():
    flat = _person(w=0, h=0, k5=(560, 250, 2))
    assert checks.judge("keep", flat.encode(), flat.encode(), W, H)[0] == "agreed"
    assert _compare([flat], [_person(w=0, h=0)])["points"][0]["d"] == 60


def test_in_pixels_is_what_the_model_pass_compares_with():
    [person] = in_pixels(_person(k0=(1, 2, 1)), W, H)
    assert person["bbox"] == pytest.approx((500, 250, 100, 200))
    assert person["kpts"][0] == pytest.approx((1, 2, 1))


# --- a dataset where every decision gets a second look ----------------------

class Room:
    """Anna, Boris and Vera work on 100 and 200, each with one labelled person."""

    def __init__(self, session, root):
        self.s, self.root = session, root
        self.calls = []

    def next(self, user, task="all", now=T0, order="name"):
        return acquire(self.s, "a", task, user, now, 180, order)

    def ahead(self, user, task="all", now=T0):
        return acquire_ahead(self.s, "a", task, user, now, 180)

    def act(self, user, action, stem="100", task="all", instances=None, now=T0, comment=""):
        apply_action(self.s, "a", self.root, stem, task, user, action, instances, now, comment)

    def open(self, user, stem="100", now=T0):
        return open_image(self.s, "a", self.root, stem, user, now, 180)[1]

    def undo(self, user, task="all", now=T0, lease_id=None):
        return undo_last(self.s, "a", self.root, task, user, lease_id, now, 180)

    def settle(self, user, choice, now=T0):
        settle(self.s, self.root, self.check().id, user, choice, now)

    def refused(self, call, *args, match, **kwargs):
        with pytest.raises(Refused, match=match):
            call(*args, **kwargs)
        self.s.rollback()

    def check(self):
        """The latest check."""
        self.s.expire_all()
        return self.s.query(Check).order_by(Check.id.desc()).first()

    def status(self):
        return self.check().status

    def lease(self, stem="100"):
        self.s.expire_all()
        return self.s.query(Lease).filter(Lease.stem == stem, Lease.released_at.is_(None)).one_or_none()

    def look(self, user=BORIS, by=ANNA, action="keep"):
        """`by` decides about 100, and `user` has it for a second look."""
        self.act(by, action)
        assert self.next(user) == "100"
        assert self.lease().check_id == self.check().id
        return self.lease().id

    def state(self):
        """Everything that a second look must leave alone."""
        page = gallery.page(self.s, self.root, "a", T0, status="", sort="recent")
        return (_files(self.root), _row_of(self.s), page, gallery.reviewers(self.s, "a"),
                [leasing.task_stats(self.s, "a", task) for task in leasing.TASKS], list(self.calls))


def moved(root, by, stem="100"):
    """What the browser sends when somebody moves the head by so many pixels."""
    text = (root / "labels" / f"{stem}.txt").read_text()
    [person] = _submitted(text)
    person["kpts"][0][0] += by
    return [person]


@pytest.fixture
def room(db_session, tmp_path, monkeypatch):
    monkeypatch.setattr(checks, "MAX_SHARE", 1)
    _two(db_session, tmp_path)
    db_session.add_all([User(id=VERA, username="vera"), DatasetSettings(dataset="a", check_share=1)])
    db_session.commit()
    room = Room(db_session, tmp_path)
    fswriter.set_change_sink(lambda _dd, path, op: room.calls.append((path, op)))
    yield room
    fswriter.set_change_sink(None)


# --- which decisions -------------------------------------------------------

@pytest.mark.parametrize("task", ["all", "model"])
@pytest.mark.parametrize("action", ["keep", "clear", "edit", "replace"])
def test_a_decision_from_a_queue_gets_a_second_look(room, action, task):
    room.act(ANNA, action, task=task, instances=[])
    check, review = room.check(), room.s.query(Review).one()
    assert (check.status, check.review_id, check.dataset, check.stem) == ("open", review.id, "a", "100")
    assert review.second_look is False


def test_no_second_look_at_a_drop_or_a_question_or_a_single_image(room):
    room.act(ANNA, "unsure")
    room.act(BORIS, "keep", task="unsure")
    room.open(ANNA)
    room.act(ANNA, "clear", task=OPEN)
    room.undo(ANNA)                                     # a reviewed image, back from the gallery
    room.act(ANNA, "clear")
    room.open(ANNA, "200")
    room.act(ANNA, "keep", stem="200", task=OPEN)
    room.undo(ANNA)
    room.act(ANNA, "drop", stem="200")
    assert room.s.query(Review).count() == 6 and room.check() is None


def test_the_share_decides_how_many(room, monkeypatch):
    settings = room.s.get(DatasetSettings, "a")
    for share, chance, expected in ((0.05, 0.049, 1), (0.05, 0.05, 0), (0, 0, 0), (None, 0, 0)):
        if share is None:
            room.s.delete(settings)
        else:
            settings.check_share = share
        room.s.commit()
        monkeypatch.setattr(checks.random, "random", lambda: chance)
        room.act(ANNA, "keep")
        assert room.s.query(Check).filter_by(status="open").count() == expected, share
        room.undo(ANNA)


# --- who gets it -----------------------------------------------------------

def test_nobody_gets_their_own_image(room):
    room.act(ANNA, "keep")
    assert room.next(ANNA) == "200" and room.ahead(ANNA) is None
    room.act(ANNA, "keep", stem="200")
    assert room.next(ANNA) is None and room.ahead(ANNA) is None


def test_second_looks_come_first_and_go_to_one_person(room):
    room.act(ANNA, "keep", stem="200")
    assert (room.next(BORIS), room.next(VERA)) == ("200", "100")
    assert room.lease("200").check_id == room.check().id
    assert room.lease("100").check_id is None
    assert room.next(VERA) is None                      # boris has it on the screen


def test_the_oldest_check_comes_first(room):
    room.act(ANNA, "keep", stem="200")
    room.act(ANNA, "keep")
    assert [room.next(BORIS), room.next(VERA)] == ["200", "100"]


def test_a_second_look_can_be_taken_ahead(room):
    assert room.next(BORIS) == "100"
    room.act(ANNA, "keep", stem="200")
    assert room.ahead(BORIS) == "200"
    lease = room.lease("200")
    assert lease.ahead and lease.check_id == room.check().id
    assert room.next(VERA) == "200"                     # nothing else is left, so she gets it
    assert (room.lease("200").user_id, room.lease("200").check_id) == (VERA, room.check().id)
    room.act(BORIS, "keep")
    assert room.next(BORIS) is None


def test_the_one_taken_ahead_is_handed_out_next(room):
    room.next(BORIS)
    room.act(ANNA, "keep", stem="200")
    room.ahead(BORIS)
    room.act(BORIS, "keep")
    assert room.next(BORIS) == "200" and not room.lease("200").ahead
    room.act(BORIS, "keep", stem="200")
    assert {c.stem: c.status for c in room.s.query(Check)} == {"100": "open", "200": "agreed"}


def test_not_among_the_questions(room):
    room.act(ANNA, "keep")
    room.act(ANNA, "unsure", stem="200")
    assert room.next(BORIS, "unsure") == "200" and room.next(BORIS, "unsure") is None


def test_in_a_queue_only_what_belongs_there(room):
    # Everything in this queue says "labelled by a model". This one would not.
    (room.root / "model_labeled.txt").write_text("200\n")
    scan(room.s, "a", room.root)
    room.act(ANNA, "keep")
    assert room.next(BORIS, "model") == "200" and room.lease("200").check_id is None
    assert room.next(VERA, "model") is None
    assert room.next(VERA) == "100"


def test_off_means_no_second_looks(room):
    room.act(ANNA, "keep")
    room.s.get(DatasetSettings, "a").check_share = 0
    room.s.commit()
    assert (room.next(BORIS), room.next(VERA)) == ("200", None)
    room.act(BORIS, "clear", stem="200")
    assert room.status() == "open" and room.s.query(Check).count() == 1


def test_nobody_gets_an_image_a_second_time(room):
    room.look()
    room.act(BORIS, "keep")
    room.undo(ANNA)
    room.act(ANNA, "keep")                              # another check of the same image
    assert (room.status(), room.s.query(Check).count()) == ("open", 2)
    assert room.next(BORIS) == "200"
    assert room.next(VERA) == "100"


def test_an_image_that_has_vanished_is_not_looked_at(room):
    room.act(ANNA, "keep")
    room.s.get(Image, ("a", "100")).deleted = True
    room.s.commit()
    assert room.next(BORIS) == "200" and room.next(VERA) is None


# --- it changes nothing ----------------------------------------------------

@pytest.mark.parametrize("action", ["keep", "clear", "edit", "replace", "drop", "unsure"])
@pytest.mark.parametrize("first", ["keep", "clear"])
def test_a_second_look_changes_nothing(room, first, action):
    room.look(action=first)
    shown = room.s.query(Review).one().before["label"]
    room.calls.clear()
    before = room.state()
    people = _submitted(checks.unpacked(shown).decode())
    people[0]["kpts"][0][0] += 100
    room.act(BORIS, action, instances=people, comment="a scarecrow?")
    assert room.state() == before
    scan(room.s, "a", room.root)
    assert room.state() == before
    check, review = room.check(), room.s.query(Review).filter_by(user_id=BORIS).one()
    assert (review.second_look, review.action, check.answer_id) == (True, action, review.id)
    assert review.comment == ("a scarecrow?" if action == "unsure" else None)
    assert room.lease() is None and room.s.query(Check).count() == 1
    same = {"keep": "keep", "clear": "clear"}.get(action) == first
    assert check.status == ("agreed" if same else "disputed")
    second = checks.unpacked(check.second_label)
    if action == "clear":
        assert second == b""
    elif action in ("edit", "replace"):
        [new], [old] = (in_pixels(t.decode(), 640, 640) for t in (second, checks.unpacked(shown)))
        assert new["kpts"][0][0] == pytest.approx(old["kpts"][0][0] + 100, abs=0.01)
        assert new["kpts"][1:] == pytest.approx(old["kpts"][1:])
    else:
        assert second == checks.unpacked(shown)


def test_both_make_the_same_change(room):
    people = moved(room.root, 100)
    room.act(ANNA, "edit", instances=people)
    room.next(BORIS)
    people[0]["kpts"][0][0] += 5
    room.act(BORIS, "edit", instances=people)
    assert room.status() == "agreed"
    assert room.check().result["compared"] == [1] * NUM_KPTS


def test_who_keeps_what_the_other_corrected(room):
    room.act(ANNA, "edit", instances=moved(room.root, 100))
    room.next(BORIS)
    room.act(BORIS, "keep")
    check = room.check()
    assert check.status == "disputed" and check.result["points"] == [
        {"first": 0, "second": 0, "k": 0, "d": pytest.approx(100 / 256, abs=1e-3)}]
    assert checks.unpacked(check.second_label).decode() == _line(cls="1") + "\n"


@pytest.mark.parametrize("action", ["drop", "unsure"])
def test_a_drop_or_a_question_compares_no_points(room, action):
    room.act(ANNA, "edit", instances=moved(room.root, 100))
    room.next(BORIS)
    room.act(BORIS, action)
    assert room.check().status == "disputed" and room.check().result == {
        "missing": [], "extra": [], "points": [], "compared": [0] * NUM_KPTS}


def test_an_image_without_a_label_file(room):
    (room.root / "labels" / "100.txt").unlink()
    room.look()
    room.act(BORIS, "keep")
    assert (room.status(), room.check().second_label) == ("agreed", None)
    assert not (room.root / "labels" / "100.txt").exists()


# --- it ends when something is decided about the image itself --------------

LOST = "this image was already reviewed"


def test_undoing_the_first_decision_takes_the_second_look_back(room):
    lease_id = room.look()
    room.undo(ANNA)                                     # not hindered by boris
    assert room.status() == "void"
    assert (room.lease().user_id, room.lease().check_id) == (ANNA, None)
    assert heartbeat(room.s, lease_id, T0, 180) is False
    files, row = _files(room.root), _row_of(room.s)
    room.refused(room.act, BORIS, "clear", match=LOST)
    assert (_files(room.root), _row_of(room.s)) == (files, row)
    room.act(ANNA, "clear")
    assert _row_of(room.s)["has_label"] is False
    room.refused(room.act, BORIS, "clear", match=LOST)


def test_undoing_the_first_decision_after_the_second_look(room):
    room.look()
    room.act(BORIS, "clear")
    assert room.status() == "disputed"
    room.undo(ANNA)
    assert room.status() == "void"
    room.refused(room.undo, BORIS, match="anna is working on this image now")
    release(room.s, room.lease().id, T0)
    room.refused(room.undo, BORIS, match="anna has changed this image since")
    assert _row_of(room.s)["approved"] is False


def test_a_finished_check_outlives_the_first_decision(room):
    room.look()
    room.act(BORIS, "keep")
    room.undo(ANNA)
    assert room.status() == "agreed"


@pytest.mark.parametrize("action", ["keep", "clear", "edit", "drop", "unsure"])
@pytest.mark.parametrize("answered", [False, True])
def test_a_decision_from_the_gallery_ends_it(room, action, answered):
    lease_id = room.look()
    if answered:
        room.act(BORIS, "clear")
    room.open(VERA)                                     # boris is not in her way
    assert (room.lease().user_id, room.lease().check_id) == (VERA, None)
    room.act(VERA, action, task=OPEN, instances=[])
    assert room.status() == "void" and room.lease() is None
    files, row = _files(room.root), _row_of(room.s)
    if answered:
        room.refused(room.undo, BORIS, match="vera has changed this image since")
    else:
        assert heartbeat(room.s, lease_id, T0, 180) is False
        room.refused(room.act, BORIS, "clear", match=LOST)
    assert (_files(room.root), _row_of(room.s)) == (files, row)
    room.undo(VERA, task=OPEN)
    assert room.status() == "void" and _row_of(room.s)["approved"] is True


def test_who_only_looks_from_the_gallery_does_not_end_it(room):
    lease_id = room.look()
    theirs = room.open(VERA)
    assert heartbeat(room.s, lease_id, T0, 180) is False
    room.refused(room.act, BORIS, "keep", match=LOST)
    assert room.next(ANNA) == "200" and room.next(BORIS) is None        # nobody gets it now
    release(room.s, theirs, T0)
    assert heartbeat(room.s, lease_id, T0, 180) is True
    room.act(BORIS, "keep")
    assert room.status() == "agreed"


@pytest.mark.parametrize("state", ["open", "ahead", "answered"])
def test_deleting_a_duplicate_ends_it(room, state):
    if state == "ahead":
        room.next(BORIS)
        room.act(ANNA, "keep", stem="200")
        assert room.ahead(BORIS) == "200"
        room.act(BORIS, "keep")
        assert room.next(VERA) == "100"
    else:
        room.act(ANNA, "keep", stem="200")
        assert room.next(BORIS) == "200"
    if state == "answered":
        room.act(BORIS, "clear", stem="200")
    check = room.s.query(Check).filter_by(stem="200").one()
    room.s.add(DedupPair(dataset="a", keeper_stem="100", dup_stem="200", diff=0, pool="all"))
    room.s.commit()
    pair = dedup_queue.next_pair(room.s, room.root, "a", ANNA, T0, 180)
    assert dedup_queue.resolve(room.s, room.root, room.s.get(DedupPair, pair["id"]), ANNA,
                               "delete" if pair["dup"] == "200" else "delete_keeper", T0) == "200"
    room.s.refresh(check)
    assert check.status == "void" and room.lease("200") is None
    if state != "answered":
        room.refused(room.act, BORIS, "clear", stem="200", match="reviewed|dropped")
    restore_image(room.s, "a", room.root, "200")
    room.s.refresh(check)
    assert check.status == "void"


def test_a_restore_from_the_trash_ends_it(room):
    # The files were moved there by hand.
    lease_id = room.look()
    fswriter.move_to_trash(room.root, "", "100")
    scan(room.s, "a", room.root)
    assert restore_image(room.s, "a", room.root, "100") is True
    assert room.status() == "void" and room.lease() is None
    assert heartbeat(room.s, lease_id, T0, 180) is False


def test_a_second_look_that_said_drop_is_not_undone_by_a_restore(room):
    room.look()
    room.act(BORIS, "drop")
    fswriter.move_to_trash(room.root, "", "100")        # by hand: no decision to undo
    scan(room.s, "a", room.root)
    restore_image(room.s, "a", room.root, "100")
    [said] = room.s.query(Review).filter_by(action="drop")
    assert (said.user_id, said.undone_at) == (BORIS, None)


# --- lapsed leases, reloads and several tabs -------------------------------

def test_a_lapsed_second_look_goes_on_while_nobody_else_has_it(room):
    lease_id = room.look()
    sweep_expired(room.s, LATER)
    assert heartbeat(room.s, lease_id, LATER, 180) is True
    sweep_expired(room.s, LATER + datetime.timedelta(seconds=500))
    room.act(BORIS, "clear", now=LATER)
    assert room.status() == "disputed"
    room.refused(room.act, BORIS, "clear", now=LATER, match=LOST)       # the browser tries again
    assert heartbeat(room.s, lease_id, LATER, 180) is False


def test_a_lapsed_second_look_that_somebody_else_took(room):
    lease_id = room.look()
    sweep_expired(room.s, LATER)
    assert room.next(VERA, now=LATER) == "100"
    before = room.state()
    for _ in range(2):
        assert heartbeat(room.s, lease_id, LATER, 180) is False
        room.refused(room.act, BORIS, "clear", now=LATER, match=LOST)
        assert room.state() == before
        if room.status() == "open":
            room.act(VERA, "keep", now=LATER)
    assert room.status() == "agreed"
    assert room.s.query(Review).filter_by(user_id=BORIS).count() == 0


def test_a_second_look_does_not_disturb_a_lapsed_lease(room):
    # Vera opened the image and fell asleep. What boris thinks changes nothing for her.
    room.act(ANNA, "keep")
    lease_id = room.open(VERA)
    sweep_expired(room.s, LATER)
    room.next(BORIS, now=LATER)
    room.act(BORIS, "clear", now=LATER)
    assert heartbeat(room.s, lease_id, LATER, 180) is True
    room.act(VERA, "clear", task=OPEN, now=LATER)
    assert _row_of(room.s)["has_label"] is False


def test_a_lapsed_lease_from_the_gallery_goes_before_a_second_look(room):
    room.act(ANNA, "keep")
    room.open(VERA)
    sweep_expired(room.s, LATER)
    assert room.next(BORIS, now=LATER) == "100"
    room.act(VERA, "clear", task=OPEN, now=LATER)
    assert room.status() == "void" and room.lease() is None
    assert _row_of(room.s)["has_label"] is False


def test_a_reload_brings_the_second_look_back(room):
    room.look()
    assert leasing.resume(room.s, "a", "all", BORIS, T0, 180) == "100"
    assert room.lease().check_id == room.check().id


def test_the_same_image_from_a_queue_and_from_the_gallery(room):
    # One tab shows it as it was before anna, the other as it is now.
    room.look(action="clear")
    theirs = room.open(BORIS)
    assert (room.lease().id, room.lease().check_id) == (theirs, None)
    before = room.state()
    room.refused(room.act, BORIS, "keep", match=LOST)                   # the first tab
    assert room.state() == before and room.lease().id == theirs
    room.act(BORIS, "edit", task=OPEN, instances=[])                    # the second
    assert room.status() == "void"
    assert room.s.query(Review).filter_by(user_id=BORIS).one().second_look is False
    room.refused(room.act, BORIS, "keep", match=LOST)


def test_the_same_image_from_the_gallery_and_then_from_a_queue(room):
    room.act(ANNA, "keep")
    room.open(BORIS)
    sweep_expired(room.s, LATER)
    assert room.next(BORIS, now=LATER) == "100"
    room.act(BORIS, "clear", task=OPEN, now=LATER)                      # not the second look
    assert _row_of(room.s)["has_label"] is False and room.status() == "void"
    room.refused(room.act, BORIS, "keep", now=LATER, match=LOST)
    assert _row_of(room.s)["has_label"] is False


# --- undo by the second person ---------------------------------------------

@pytest.mark.parametrize("action", ["keep", "clear", "drop", "unsure"])
def test_the_second_person_takes_their_answer_back(room, action):
    room.look()
    before = room.state()
    room.act(BORIS, action)
    room.next(BORIS)
    img, lease_id, undone = room.undo(BORIS, lease_id=room.lease("200").id)
    assert (img.stem, undone, room.lease("200")) == ("100", action, None)
    assert (room.lease().id, room.lease().check_id) == (lease_id, room.check().id)
    check = room.check()
    assert (check.status, check.answer_id, check.second_label, check.result) == ("open", None, None, None)
    assert room.state() == before
    room.act(BORIS, "clear")
    assert room.status() == "disputed"


def test_undo_goes_back_past_a_second_look(room):
    room.next(BORIS)
    room.act(BORIS, "clear")
    room.act(ANNA, "keep", stem="200")
    assert room.next(BORIS) == "200"
    room.act(BORIS, "keep", stem="200")
    assert [room.undo(BORIS)[0].stem, room.undo(BORIS)[0].stem] == ["200", "100"]
    assert _row_of(room.s)["has_label"] is True


def test_no_undo_of_a_second_look_from_the_gallery(room):
    room.look()
    room.act(BORIS, "clear")
    room.refused(room.undo, BORIS, task=OPEN, match="in a queue")
    assert room.status() == "disputed"


def test_undo_after_somebody_opened_the_image(room):
    room.look()
    room.act(BORIS, "clear")
    room.open(VERA)
    room.refused(room.undo, BORIS, match="vera is working on this image now")
    room.act(VERA, "clear", task=OPEN)
    room.undo(VERA, task=OPEN)
    release(room.s, room.lease().id, T0)
    room.undo(BORIS)                                    # it is as anna left it again
    assert room.status() == "open"


# --- settling --------------------------------------------------------------

def _disputed(room, second="keep", **more):
    """Anna moved the head, and boris did something else."""
    room.act(ANNA, "edit", instances=moved(room.root, 100))
    room.next(BORIS)
    room.act(BORIS, second, **more)
    assert room.status() == "disputed"


def test_settle_for_the_first(room):
    _disputed(room)
    files, row = _files(room.root), _row_of(room.s)
    room.settle(VERA, "first")
    assert (_files(room.root), _row_of(room.s)) == (files, row)
    review = room.s.query(Review).filter_by(user_id=VERA).one()
    assert (review.action, review.second_look, review.task) == ("keep", False, OPEN)
    assert (room.status(), room.check().settled_by) == ("settled", review.id)
    assert room.s.query(Check).count() == 1             # that gets no second look


@pytest.mark.parametrize("second, saved_as", [("keep", "edit"), ("edit", "edit"), ("clear", "clear")])
def test_settle_for_the_second_label(room, second, saved_as):
    _disputed(room, second, instances=moved(room.root, -100))
    files, row = _files(room.root), _row_of(room.s)
    room.settle(VERA, "second")
    assert (room.root / "labels" / "100.txt").read_bytes() == checks.unpacked(room.check().second_label)
    assert _row_of(room.s)["has_label"] is (second != "clear")
    review = room.s.query(Review).filter_by(user_id=VERA).one()
    assert (review.action, room.check().settled_by) == (saved_as, review.id)
    room.undo(VERA, task=OPEN)
    assert (room.status(), room.check().settled_by) == ("disputed", None)
    assert (_files(room.root), _row_of(room.s)) == (files, row)
    release(room.s, room.lease().id, T0)
    room.settle(ANNA, "first")
    assert room.status() == "settled"


def test_settle_for_no_label_file_at_all(room):
    (room.root / "labels" / "100.txt").unlink()
    room.act(ANNA, "edit", instances=[{"kpts": [[50.0, 60.0, 2]] * 15}])
    room.next(BORIS)
    room.act(BORIS, "keep")
    room.settle(VERA, "second")
    assert not (room.root / "labels" / "100.txt").exists()
    room.undo(VERA, task=OPEN)
    assert (room.root / "labels" / "100.txt").read_text() != ""


def test_settle_for_a_drop(room):
    _disputed(room, "drop")
    room.settle(VERA, "second")
    assert room.s.get(Image, ("a", "100")).deleted and (room.root / ".trash" / "100.jpg").exists()
    restore_image(room.s, "a", room.root, "100")        # which undoes that
    assert room.status() == "disputed"
    room.settle(VERA, "second")
    room.undo(VERA, task=OPEN)
    assert room.status() == "disputed" and _row_of(room.s)["deleted"] is False


def test_settle_for_a_question(room):
    _disputed(room, "unsure", comment="a scarecrow?")
    room.settle(VERA, "second")
    assert _question(room.s) == ("a scarecrow?", VERA, T0)
    assert room.next(ANNA, "unsure") == "100"
    room.act(ANNA, "keep", task="unsure")
    assert room.status() == "settled"


def test_settling_ends_all_undo_before_it(room):
    _disputed(room)
    room.settle(VERA, "first")
    room.refused(room.undo, BORIS, match="vera has changed this image since")
    room.refused(room.undo, ANNA, match="vera has changed this image since")
    assert room.status() == "settled"
    room.undo(VERA, task=OPEN)
    release(room.s, room.lease().id, T0)
    room.undo(BORIS)
    assert room.status() == "open"


def test_settling_is_refused_while_somebody_works_on_the_image(room):
    _disputed(room)
    lease_id = room.open(ANNA)
    files = _files(room.root)
    room.refused(room.settle, VERA, "second", match="anna is working on this image now")
    room.settle(ANNA, "first")                          # her own tab is not in the way
    room.refused(room.settle, VERA, "second", match="settled already")
    assert heartbeat(room.s, lease_id, T0, 180) is False
    assert _files(room.root) == files


def test_settling_by_editing(room):
    _disputed(room)
    check_id = room.check().id
    room.open(VERA)
    room.act(VERA, "edit", task=OPEN, instances=[])
    assert room.status() == "void"
    with pytest.raises(Refused, match="has changed since"):
        settle(room.s, room.root, check_id, VERA, "first", T0)


def test_a_failed_settle_leaves_everything_as_it_was(room, monkeypatch):
    _disputed(room)
    files = _files(room.root)

    def full_disk(*_args):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(fswriter, "append_keep", full_disk)
    with pytest.raises(OSError):
        room.settle(VERA, "second")
    assert _files(room.root) == files
    assert (room.status(), room.check().settled_by) == ("disputed", None)

