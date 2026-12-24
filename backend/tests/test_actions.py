import datetime
from pathlib import Path
import pytest
from PIL import Image as PILImage
from sqlalchemy.exc import IntegrityError
from app import fswriter
from app.dataset import scan
from app.labels import parse_rows
from app.leasing import OPEN, acquire, acquire_ahead, heartbeat, sweep_expired
from app.models import Image, Lease, User, Review
from app.actions import (NothingToUndo, Refused, UnknownImage, apply_action,
                         instances_to_text, open_image, restore_image, undo_last)

NOW = datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc)


def _ds(root: Path):
    (root / "images").mkdir(parents=True)
    (root / "labels").mkdir(parents=True)
    for stem in ("100",):
        PILImage.new("RGB", (640, 640)).save(root / "images" / f"{stem}.jpg")
        (root / "labels" / f"{stem}.txt").write_text("0 0.5 0.5 0.1 0.2\n")
    (root / "model_labeled.txt").write_text("100 0.9 r\n")
    return root


def _seed(session, dataset="a"):
    u = User(username="u1")
    session.add(u)
    session.add(Image(dataset=dataset, stem="100", in_model_labeled=True, has_label=True))
    session.commit()
    return u


def test_instances_to_text_refits_box_and_drops_empty():
    insts = [
        {"kpts": [[100.0, 50.0, 2]] + [[0.0, 0.0, 0]] * 13 + [[200.0, 150.0, 2]]},
        {"kpts": [[0.0, 0.0, 0]] * 15},
    ]
    text = instances_to_text(insts, 640, 640)
    lines = text.strip().split("\n")
    assert len(lines) == 1
    p = lines[0].split()
    assert p[0] == "0"
    assert p[3] == "0.162500" and p[4] == "0.162500"  # bw=(202-98)/640=0.1625, bh=(152-48)/640


def test_keep_appends_reviewed_keep_and_approves(db_session, tmp_path):
    u = _seed(db_session)
    _ds(tmp_path)
    apply_action(db_session, "a", tmp_path, "100", "model", u.id, "keep")
    assert (tmp_path / "reviewed_keep.txt").read_text() == "100\n"
    assert db_session.get(Image, ("a", "100")).approved is True
    assert db_session.query(Review).filter_by(action="keep").count() == 1


def test_clear_writes_empty_label(db_session, tmp_path):
    u = _seed(db_session)
    _ds(tmp_path)
    apply_action(db_session, "a", tmp_path, "100", "model", u.id, "clear")
    assert (tmp_path / "labels" / "100.txt").read_text() == ""
    img = db_session.get(Image, ("a", "100"))
    assert img.approved is True and img.has_label is False


def test_drop_moves_to_trash_and_prunes(db_session, tmp_path):
    u = _seed(db_session)
    _ds(tmp_path)
    apply_action(db_session, "a", tmp_path, "100", "model", u.id, "drop")
    assert not (tmp_path / "images" / "100.jpg").exists()
    assert (tmp_path / ".trash" / "100.jpg").exists()
    assert (tmp_path / "model_labeled.txt").read_text() == ""
    img = db_session.get(Image, ("a", "100"))
    assert img.deleted is True and img.approved is False


def test_replace_writes_label_from_kpts(db_session, tmp_path):
    u = _seed(db_session)
    _ds(tmp_path)
    insts = [{"kpts": [[100.0, 50.0, 2]] + [[0.0, 0.0, 0]] * 13 + [[200.0, 150.0, 2]]}]
    apply_action(db_session, "a", tmp_path, "100", "model", u.id, "replace",
                 instances=insts)
    text = (tmp_path / "labels" / "100.txt").read_text()
    assert text.startswith("0 ")
    img = db_session.get(Image, ("a", "100"))
    assert img.approved is True and img.has_label is True
    assert db_session.query(Review).filter_by(action="replace").count() == 1


def test_unknown_action_raises(db_session, tmp_path):
    u = _seed(db_session)
    _ds(tmp_path)
    with pytest.raises(ValueError):
        apply_action(db_session, "a", tmp_path, "100", "model", u.id, "frobnicate")


def test_edit_writes_into_the_shard(db_session, tmp_path):
    (tmp_path / "labels" / "003").mkdir(parents=True)
    (tmp_path / "images" / "003").mkdir(parents=True)
    PILImage.new("RGB", (100, 100)).save(tmp_path / "images" / "003" / "100.jpg")
    db_session.add_all([
        Image(dataset="a", stem="100", shard="003", width=100, height=100),
        User(id=1, username="u"),
    ])
    db_session.commit()
    apply_action(db_session, "a", tmp_path, "100", "all", 1, "clear")
    assert (tmp_path / "labels" / "003" / "100.txt").read_text() == ""
    assert not (tmp_path / "labels" / "100.txt").exists()


def test_keep_only_touches_its_own_dataset(db_session, tmp_path):
    _ds(tmp_path)
    db_session.add_all([
        Image(dataset="a", stem="100"),
        Image(dataset="b", stem="100"),
        User(id=1, username="u"),
    ])
    db_session.commit()
    apply_action(db_session, "a", tmp_path, "100", "all", 1, "keep")
    assert db_session.get(Image, ("a", "100")).approved is True
    assert db_session.get(Image, ("b", "100")).approved is False
    review = db_session.query(Review).one()
    assert review.dataset == "a"


def test_unknown_image_raises_and_writes_nothing(db_session, tmp_path):
    # A stem with no row has no shard. A permissive "" would put the label at
    # the flat root of a sharded dataset, where it desynchronises the local
    # mirror from the remote repository.
    _ds(tmp_path)
    db_session.add(User(id=1, username="u"))
    db_session.commit()
    with pytest.raises(UnknownImage):
        apply_action(db_session, "a", tmp_path, "999", "all", 1, "clear")
    assert not (tmp_path / "labels" / "999.txt").exists()
    assert db_session.query(Review).count() == 0


# --- what an edit writes ---------------------------------------------------

def _line(cls="0", cx=0.5, cy=0.5, w=0.2, h=0.4, x=0.45, v="2"):
    pts = " ".join(f"{x + i / 1000:.6f} {0.4 + i / 1000:.6f} {v}" for i in range(15))
    return f"{cls} {cx:.6f} {cy:.6f} {w:.6f} {h:.6f} {pts}"


def _submitted(text, width=640, height=640):
    """What the browser sends for an unchanged file: normalized to pixels."""
    out = []
    for src, row in enumerate(parse_rows(text)):
        if row.inst is not None:
            i = row.inst
            out.append({"src": src, "kpts": [[k.x * width, k.y * height, k.v] for k in i.kpts],
                        "box": ((i.cx - i.w / 2) * width, (i.cy - i.h / 2) * height,
                                (i.cx + i.w / 2) * width, (i.cy + i.h / 2) * height)})
    return out


def _values(line):
    return [float(v) for v in line.split()]


def test_untouched_rows_are_copied_byte_for_byte():
    odd = _line(cls="1", x=0.1) + "  "                          # another class, spaces at the end
    fractional = _line(x=0.2, v="0.9")
    all_hidden = _line(x=0.3, v="0")
    precise = _line().replace("0.400000", "0.40000012345")
    text = "\r\n".join([odd, "", fractional, all_hidden, precise]) + "\r\n"
    insts = _submitted(text, 1920, 1080)
    assert instances_to_text(insts, 1920, 1080, text) == text.replace("\r\n\r\n", "\r\n")

    insts[1]["kpts"][0][0] += 5                                  # one person moves
    lines = instances_to_text(insts, 1920, 1080, text).splitlines()
    assert [lines[0], lines[2], lines[3]] == [odd, all_hidden, precise]
    assert lines[1] != fractional


def test_a_changed_row_keeps_its_class_and_the_submitted_box():
    text = _line(cls="3") + "\n"
    inst, = _submitted(text)
    inst["kpts"][0] = [300, 310, 1]
    inst["box"] = (100, 110, 500, 510)
    got = _values(instances_to_text([inst], 640, 640, text))
    assert got[0] == 3
    assert got[1:5] == pytest.approx([300 / 640, 310 / 640, 400 / 640, 400 / 640], abs=1e-6)
    assert got[5:8] == pytest.approx([300 / 640, 310 / 640, 1], abs=1e-6)


def test_a_box_change_alone_is_a_change():
    text = _line() + "\n"
    inst, = _submitted(text)
    inst["box"] = (10, 20, 630, 640)
    assert _values(instances_to_text([inst], 640, 640, text))[3] == pytest.approx(620 / 640)


def test_a_new_person_is_class_0_and_gets_a_fitted_box():
    text = _line(cls="3") + "\n"
    new = {"kpts": [[100.0, 50.0, 2]] + [[0.0, 0.0, 0]] * 14, "src": None, "box": None}
    line = instances_to_text(_submitted(text) + [new], 640, 640, text).splitlines()[1]
    assert _values(line)[:5] == pytest.approx([0, 100 / 640, 50 / 640, 8 / 640, 8 / 640])


@pytest.mark.parametrize("src", [-1, 1, 7])
def test_a_src_that_names_no_readable_row_is_a_new_person(src):
    text = _line(cls="3") + "\n0 broken\n"
    inst = {**_submitted(text)[0], "src": src}
    assert instances_to_text([inst], 640, 640, text).startswith("0 ")


def test_every_written_coordinate_is_inside_the_image():
    kpts = [[-50.0, 700.0, 2], [650.0, -3.0, 1]] + [[-9.0, 9999.0, 0]] * 13
    for box in (None, (-40, -40, 700, 700), (650, 10, 700, 20)):
        got = _values(instances_to_text([{"kpts": kpts, "box": box}], 640, 640))
        cx, cy, w, h = got[1:5]
        assert min(cx - w / 2, cy - h / 2) >= -1e-6 and max(cx + w / 2, cy + h / 2) <= 1 + 1e-6
        assert w > 0 and h > 0
        assert all(0 <= c <= 1 for c in got[5::3] + got[6::3])


def test_an_untouched_row_the_trainer_would_reject_is_repaired():
    # One value out of range and ultralytics drops the image with everybody on it.
    outside = _line(cls="2").replace("0.450000 0.400000 2", "-0.163000 0.400000 2")
    text = outside + "\n0 0.5 0.5 0.1 0.2\n"
    first, second = map(_values, instances_to_text(_submitted(text), 640, 640, text).splitlines())
    assert first[0] == 2 and first[5] == 0.0 and first[6] == 0.4
    assert second == [0, 0.5, 0.5, 0.1, 0.2] + [0] * 45           # the trainer wants 50 columns


def test_edit_drops_only_the_rows_nobody_could_see(db_session, tmp_path):
    u = _seed(db_session)
    label = _ds(tmp_path) / "labels" / "100.txt"
    text = _line(cls="1") + "\n0 0.5 abc\n"
    label.write_text(text)
    apply_action(db_session, "a", tmp_path, "100", "all", u.id, "edit", _submitted(text))
    assert label.read_text() == _line(cls="1") + "\n"


def test_an_edit_that_changes_nothing_leaves_the_file_alone(db_session, tmp_path):
    u = _seed(db_session)
    label = _ds(tmp_path) / "labels" / "100.txt"
    label.write_text(_line())                                     # no final newline
    calls = []
    fswriter.set_change_sink(lambda _dd, path, op: calls.append(path))
    try:
        apply_action(db_session, "a", tmp_path, "100", "all", u.id, "edit", _submitted(_line()))
    finally:
        fswriter.set_change_sink(None)
    assert label.read_text() == _line()
    assert "labels/100.txt" not in calls
    assert db_session.get(Image, ("a", "100")).approved is True


def test_edit_measures_the_image_as_it_is_displayed(db_session, tmp_path):
    u = _seed(db_session)
    _ds(tmp_path)
    exif = PILImage.Exif()
    exif[0x0112] = 6
    PILImage.new("RGB", (640, 320)).save(tmp_path / "images" / "100.jpg", exif=exif)
    apply_action(db_session, "a", tmp_path, "100", "all", u.id, "edit",
                 [{"kpts": [[160.0, 320.0, 2]] * 15}])
    assert _values((tmp_path / "labels" / "100.txt").read_text())[5:7] == [0.5, 0.5]


def test_edit_without_instances_is_an_error(db_session, tmp_path):
    u = _seed(db_session)
    label = _ds(tmp_path) / "labels" / "100.txt"
    with pytest.raises(ValueError):
        apply_action(db_session, "a", tmp_path, "100", "all", u.id, "edit")
    assert label.read_text() != ""


# --- who may submit --------------------------------------------------------

def _files(root):
    return {str(p.relative_to(root)): p.read_bytes() for p in root.rglob("*") if p.is_file()}


def _two(session, root, labels=("100", "200")):
    _ds(root)
    for stem in labels:
        PILImage.new("RGB", (640, 640)).save(root / "images" / f"{stem}.jpg")
        (root / "labels" / f"{stem}.txt").write_text(_line(cls="1") + "\n")
    (root / "bad_labels.txt").write_text("300 0.9 x\n100 0.7 iou=0.40 kd=0.310\n200 0.5 y\n")
    (root / "model_labeled.txt").write_text("100\n200\n")
    session.add_all([User(id=1, username="anna"), User(id=2, username="boris")])
    session.commit()
    scan(session, "a", root)


def _act(session, root, action, instances=None, user=1, stem="100", task="all", comment=""):
    apply_action(session, "a", root, stem, task, user, action, instances, NOW, comment)


def _undo(session, root, user=1, lease_id=None):
    return undo_last(session, "a", root, "all", user, lease_id, NOW, 180)


def test_a_submit_after_the_lease_lapsed_is_fine_while_nobody_took_the_image(db_session, tmp_path):
    _two(db_session, tmp_path)
    acquire(db_session, "a", "all", 1, NOW, 180)
    later = NOW + datetime.timedelta(seconds=500)
    sweep_expired(db_session, later)
    apply_action(db_session, "a", tmp_path, "100", "all", 1, "clear", now=later)
    assert db_session.get(Image, ("a", "100")).approved is True


@pytest.mark.parametrize("action", ["keep", "drop", "clear", "edit"])
def test_a_late_submit_never_touches_somebody_elses_image(db_session, tmp_path, action):
    _two(db_session, tmp_path)
    acquire(db_session, "a", "all", 1, NOW, 180)
    later = NOW + datetime.timedelta(seconds=500)
    sweep_expired(db_session, later)
    assert acquire(db_session, "a", "all", 2, later, 180) == "100"
    before = _files(tmp_path)
    with pytest.raises(Refused, match="boris is working on this image now"):
        apply_action(db_session, "a", tmp_path, "100", "all", 1, action, [], now=later)
    db_session.rollback()
    apply_action(db_session, "a", tmp_path, "100", "all", 2, "keep", now=later)
    before["reviewed_keep.txt"] = b"100\n"
    with pytest.raises(Refused, match="already reviewed"):
        apply_action(db_session, "a", tmp_path, "100", "all", 1, action, [], now=later)
    assert _files(tmp_path) == before


def test_a_submit_on_a_deleted_image_leaves_no_stray_label(db_session, tmp_path):
    # Somebody else removed it as a duplicate while it was being edited.
    _two(db_session, tmp_path)
    acquire(db_session, "a", "all", 1, NOW, 180)
    fswriter.move_to_trash(tmp_path, "", "100")
    db_session.get(Image, ("a", "100")).deleted = True
    db_session.commit()
    with pytest.raises(Refused, match="dropped"):
        apply_action(db_session, "a", tmp_path, "100", "all", 1, "clear", now=NOW)
    assert not (tmp_path / "labels" / "100.txt").exists()


def test_submit_releases_the_lease_whatever_its_task(db_session, tmp_path):
    _two(db_session, tmp_path)
    acquire(db_session, "a", "all", 1, NOW, 180)
    apply_action(db_session, "a", tmp_path, "100", "model", 1, "keep", now=NOW)
    assert db_session.query(Lease).filter(Lease.released_at.is_(None)).count() == 0


def test_an_action_on_a_missing_file_does_not_report_success(db_session, tmp_path):
    _two(db_session, tmp_path)
    (tmp_path / "images" / "100.jpg").unlink()
    with pytest.raises(Refused, match="gone"):
        apply_action(db_session, "a", tmp_path, "100", "all", 1, "drop", now=NOW)
    assert db_session.query(Review).count() == 0
    assert db_session.get(Image, ("a", "100")).deleted is True      # out of the queue


def test_an_unknown_user_changes_nothing_on_disk(db_session, tmp_path):
    _two(db_session, tmp_path)
    before = _files(tmp_path)
    with pytest.raises(IntegrityError):
        apply_action(db_session, "a", tmp_path, "100", "all", 999, "clear", now=NOW)
    assert _files(tmp_path) == before


@pytest.mark.parametrize("action,broken", [
    ("clear", "append_keep"), ("edit", "append_keep"), ("drop", "prune_from_lists")])
def test_a_failure_halfway_puts_the_files_back(db_session, tmp_path, monkeypatch, action, broken):
    _two(db_session, tmp_path)
    before = _files(tmp_path)

    def full_disk(*_args):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(fswriter, broken, full_disk)
    with pytest.raises(OSError):
        apply_action(db_session, "a", tmp_path, "100", "all", 1, action, [], now=NOW)
    assert _files(tmp_path) == before
    db_session.rollback()
    img = db_session.get(Image, ("a", "100"))
    assert (img.approved, img.deleted) == (False, False)
    assert db_session.query(Review).count() == 0


# --- undo ------------------------------------------------------------------

_ROW = ("approved", "deleted", "has_label", "in_bad_labels", "in_model_labeled",
        "flag_score", "flag_reason", "shard", "question", "asked_by", "asked_at")


def _row_of(session, stem="100"):
    session.expire_all()
    img = session.get(Image, ("a", stem))
    return {c: getattr(img, c) for c in _ROW}


@pytest.mark.parametrize("asked", [False, True])
@pytest.mark.parametrize("action", ["keep", "drop", "clear", "edit", "replace", "unsure"])
def test_undo_restores_the_previous_state_exactly(db_session, tmp_path, action, asked):
    _two(db_session, tmp_path)
    if asked:
        _act(db_session, tmp_path, "unsure", user=2, comment="a scarecrow?")
    files, row = _files(tmp_path), _row_of(db_session)
    _act(db_session, tmp_path, action, [{"kpts": [[50.0, 60.0, 2]] * 15}],
         task="unsure" if asked else "all")
    assert (_files(tmp_path) == files) == (action == "unsure")
    assert _row_of(db_session) != row
    img, lease_id, undone = _undo(db_session, tmp_path)
    assert (img.stem, undone) == ("100", action)
    assert {k: v for k, v in _files(tmp_path).items() if v} == files      # but for an empty list
    assert _row_of(db_session) == row
    lease = db_session.get(Lease, lease_id)
    assert (lease.stem, lease.user_id, lease.released_at) == ("100", 1, None)
    scan(db_session, "a", tmp_path)
    assert _row_of(db_session) == row


def test_undo_removes_a_label_the_action_created(db_session, tmp_path):
    _two(db_session, tmp_path)
    (tmp_path / "labels" / "100.txt").unlink()
    calls = []
    apply_action(db_session, "a", tmp_path, "100", "all", 1, "clear", now=NOW)
    fswriter.set_change_sink(lambda _dd, path, op: calls.append((path, op)))
    try:
        _undo(db_session, tmp_path)
    finally:
        fswriter.set_change_sink(None)
    assert not (tmp_path / "labels" / "100.txt").exists()
    assert ("labels/100.txt", "delete") in calls


def test_undo_queues_the_restored_files_for_the_hub(db_session, tmp_path):
    _two(db_session, tmp_path)
    calls = []
    fswriter.set_change_sink(lambda _dd, path, op: calls.append((path, op)))
    try:
        for action in ("drop", "clear"):
            apply_action(db_session, "a", tmp_path, "100", "all", 1, action, now=NOW)
            calls.clear()
            _undo(db_session, tmp_path)
            repo = {c for c in calls if c[0].startswith(("images/", "labels/"))}
            assert repo == {("labels/100.txt", "add")} | (
                {("images/100.jpg", "add")} if action == "drop" else set())
    finally:
        fswriter.set_change_sink(None)


def test_undo_walks_back_and_ends(db_session, tmp_path):
    _two(db_session, tmp_path)
    for stem in ("100", "200"):
        apply_action(db_session, "a", tmp_path, stem, "all", 1, "keep", now=NOW)
    img, first, _ = _undo(db_session, tmp_path)
    assert img.stem == "200"
    img, _second, _ = _undo(db_session, tmp_path, lease_id=first)
    assert img.stem == "100"
    assert db_session.get(Lease, first).released_at is not None        # 200 is free again
    with pytest.raises(NothingToUndo):
        _undo(db_session, tmp_path)
    with pytest.raises(NothingToUndo):
        _undo(db_session, tmp_path, user=2)                            # only one's own


def test_undo_is_refused_when_the_image_moved_on(db_session, tmp_path):
    _two(db_session, tmp_path)
    apply_action(db_session, "a", tmp_path, "100", "all", 1, "clear", now=NOW)

    img = db_session.get(Image, ("a", "100"))
    img.approved = False                                               # say, a list was edited
    db_session.commit()
    acquire(db_session, "a", "all", 2, NOW, 180)
    with pytest.raises(Refused, match="boris is working on this image now"):
        _undo(db_session, tmp_path)
    db_session.rollback()

    apply_action(db_session, "a", tmp_path, "100", "all", 2, "keep", now=NOW)
    with pytest.raises(Refused, match="boris has changed this image since"):
        _undo(db_session, tmp_path)
    db_session.rollback()
    _undo(db_session, tmp_path, user=2)
    db_session.query(Lease).delete()
    db_session.commit()

    (tmp_path / "labels" / "100.txt").write_text(_line() + "\n")       # changed by a sync
    with pytest.raises(Refused, match="label of this image has changed"):
        _undo(db_session, tmp_path)
    assert (tmp_path / "labels" / "100.txt").read_text() == _line() + "\n"


def test_undo_of_a_drop_needs_the_trash(db_session, tmp_path):
    _two(db_session, tmp_path)
    apply_action(db_session, "a", tmp_path, "100", "all", 1, "drop", now=NOW)
    fswriter.purge_trash(tmp_path)
    with pytest.raises(Refused, match="no longer in the trash"):
        _undo(db_session, tmp_path)
    db_session.rollback()
    assert db_session.get(Image, ("a", "100")).deleted is True


# --- restoring from the trash ----------------------------------------------

def test_restore_updates_the_row_the_lists_and_the_undo_history(db_session, tmp_path):
    _two(db_session, tmp_path)
    files, row = _files(tmp_path), _row_of(db_session)
    apply_action(db_session, "a", tmp_path, "100", "all", 1, "drop", now=NOW)
    assert restore_image(db_session, "a", tmp_path, "100") is True
    assert _files(tmp_path) == files
    assert _row_of(db_session) == row
    with pytest.raises(NothingToUndo):                  # the drop is not there to undo any more
        _undo(db_session, tmp_path)


def test_restore_works_without_a_row(db_session, tmp_path):
    _ds(tmp_path)
    (tmp_path / ".trash" / "003").mkdir(parents=True)
    PILImage.new("RGB", (64, 32)).save(tmp_path / ".trash" / "003" / "900.png")
    (tmp_path / ".trash" / "003" / "900.txt").write_text(_line())
    assert restore_image(db_session, "a", tmp_path, "900") is True
    img = db_session.get(Image, ("a", "900"))
    assert (img.shard, img.width, img.height, img.has_label, img.deleted) == (
        "003", 64, 32, True, False)
    assert restore_image(db_session, "a", tmp_path, "901") is False


def test_restore_never_overwrites(db_session, tmp_path):
    _two(db_session, tmp_path)
    apply_action(db_session, "a", tmp_path, "100", "all", 1, "drop", now=NOW)
    (tmp_path / "labels" / "100.txt").write_text("newer")
    before = _files(tmp_path)
    with pytest.raises(Refused, match="labels/100.txt is in the way"):
        restore_image(db_session, "a", tmp_path, "100")
    assert _files(tmp_path) == before


# --- not sure --------------------------------------------------------------

def _question(session, stem="100"):
    row = _row_of(session, stem)
    return row["question"], row["asked_by"], row["asked_at"]


def test_unsure_only_leaves_a_question(db_session, tmp_path):
    _two(db_session, tmp_path)
    files, row = _files(tmp_path), _row_of(db_session)
    calls = []
    fswriter.set_change_sink(lambda *call: calls.append(call))
    try:
        _act(db_session, tmp_path, "unsure", comment="a scarecrow?")
    finally:
        fswriter.set_change_sink(None)
    assert (_files(tmp_path), calls) == (files, [])
    assert _row_of(db_session) == {**row, "question": "a scarecrow?", "asked_by": 1, "asked_at": NOW}
    review = db_session.query(Review).one()
    assert (review.action, review.comment) == ("unsure", "a scarecrow?")
    scan(db_session, "a", tmp_path)
    assert _question(db_session) == ("a scarecrow?", 1, NOW)


@pytest.mark.parametrize("action", ["keep", "clear", "edit", "drop"])
def test_a_decision_settles_the_question(db_session, tmp_path, action):
    _two(db_session, tmp_path)
    _act(db_session, tmp_path, "unsure")
    assert _question(db_session) == ("", 1, NOW)                      # without words
    _act(db_session, tmp_path, action, [], user=2, task="unsure", comment="not a question")
    assert _question(db_session) == (None, None, None)
    assert db_session.query(Review).filter_by(user_id=2).one().comment is None


def test_a_later_question_replaces_the_first_and_undo_brings_it_back(db_session, tmp_path):
    _two(db_session, tmp_path)
    _act(db_session, tmp_path, "unsure", comment="first")
    _act(db_session, tmp_path, "unsure", user=2, task="unsure", comment="second")
    assert _question(db_session) == ("second", 2, NOW)
    with pytest.raises(Refused, match="boris has changed this image since"):
        _undo(db_session, tmp_path)
    db_session.rollback()
    _undo(db_session, tmp_path, user=2)
    assert _question(db_session) == ("first", 1, NOW)


def test_a_question_about_a_reviewed_image_leaves_it_reviewed(db_session, tmp_path):
    _two(db_session, tmp_path)
    _act(db_session, tmp_path, "keep")
    files = _files(tmp_path)
    open_image(db_session, "a", tmp_path, "100", 2, NOW, 180)
    _act(db_session, tmp_path, "unsure", user=2, task=OPEN)
    assert _row_of(db_session)["approved"] is True and _files(tmp_path) == files
    assert acquire(db_session, "a", "unsure", 1, NOW, 180) == "100"
    _act(db_session, tmp_path, "keep", task="unsure")
    assert _row_of(db_session)["approved"] is True and _files(tmp_path) == files
    assert _question(db_session) == (None, None, None)


def test_restore_brings_the_question_back(db_session, tmp_path):
    _two(db_session, tmp_path)
    _act(db_session, tmp_path, "unsure", comment="a scarecrow?")
    row = _row_of(db_session)
    _act(db_session, tmp_path, "drop", user=2, task="unsure")
    assert restore_image(db_session, "a", tmp_path, "100") is True
    assert _row_of(db_session) == row


def test_undo_of_an_action_from_before_there_were_questions(db_session, tmp_path):
    _two(db_session, tmp_path)
    row = _row_of(db_session)
    _act(db_session, tmp_path, "clear")
    review = db_session.query(Review).one()
    review.before = {k: v for k, v in review.before.items() if "ask" not in k and k != "question"}
    db_session.commit()
    _undo(db_session, tmp_path)
    assert _row_of(db_session) == row


def test_the_same_question_is_not_asked_twice(db_session, tmp_path):
    # The answer to the first request got lost, and the browser tries again.
    _two(db_session, tmp_path)
    acquire(db_session, "a", "all", 1, NOW, 180)
    _act(db_session, tmp_path, "unsure")
    with pytest.raises(Refused):
        _act(db_session, tmp_path, "unsure")


def test_a_lapsed_submit_does_not_answer_a_question_it_never_saw(db_session, tmp_path):
    _two(db_session, tmp_path)
    acquire(db_session, "a", "all", 1, NOW, 180)
    later = NOW + datetime.timedelta(seconds=500)
    acquire(db_session, "a", "all", 2, later, 180)          # 200
    open_image(db_session, "a", tmp_path, "100", 2, later, 180)
    _act(db_session, tmp_path, "unsure", user=2, comment="a scarecrow?")
    with pytest.raises(Refused, match="no longer have this image open"):
        apply_action(db_session, "a", tmp_path, "100", "all", 1, "keep", now=later)
    db_session.rollback()
    assert _question(db_session)[0] == "a scarecrow?"


# --- one particular image --------------------------------------------------

def _open(session, root, user=1, stem="100", now=NOW):
    return open_image(session, "a", root, stem, user, now, 180)


def _live(session):
    """{stem: (user, task, ahead)} of the leases that are not over."""
    session.expire_all()
    return {x.stem: (x.user_id, x.task, x.ahead) for x in
            session.query(Lease).filter(Lease.released_at.is_(None))}


@pytest.mark.parametrize("action", ["keep", "drop", "clear", "edit"])
def test_a_reviewed_image_can_be_opened_changed_and_put_back(db_session, tmp_path, action):
    _two(db_session, tmp_path)
    _act(db_session, tmp_path, "keep")
    files, row = _files(tmp_path), _row_of(db_session)
    img, _lease_id = _open(db_session, tmp_path, user=2)
    assert img.approved and _live(db_session) == {"100": (2, OPEN, False)}
    _act(db_session, tmp_path, action, [], user=2, task=OPEN)
    assert _live(db_session) == {}
    undo_last(db_session, "a", tmp_path, OPEN, 2, None, NOW, 180)
    assert (_files(tmp_path), _row_of(db_session)) == (files, row)
    assert _live(db_session) == {"100": (2, OPEN, False)}
    db_session.query(Lease).delete()
    db_session.commit()
    _undo(db_session, tmp_path)                                       # and the one before that
    assert _row_of(db_session)["approved"] is False


def test_opening_an_image_takes_it_from_whoever_has_it_ahead(db_session, tmp_path):
    _two(db_session, tmp_path)
    acquire(db_session, "a", "all", 1, NOW, 180)
    acquire_ahead(db_session, "a", "all", 1, NOW, 180)
    _open(db_session, tmp_path, user=2, stem="200")
    assert _live(db_session) == {"100": (1, "all", False), "200": (2, OPEN, False)}
    assert acquire(db_session, "a", "all", 1, NOW, 180) is None


def test_opening_ones_own_images(db_session, tmp_path):
    _two(db_session, tmp_path)
    acquire(db_session, "a", "all", 1, NOW, 180)
    acquire_ahead(db_session, "a", "all", 1, NOW, 180)
    _open(db_session, tmp_path)
    _open(db_session, tmp_path, stem="200")
    assert _live(db_session) == {"100": (1, OPEN, False), "200": (1, OPEN, False)}


def test_open_is_refused(db_session, tmp_path):
    _two(db_session, tmp_path)
    acquire(db_session, "a", "all", 1, NOW, 180)
    with pytest.raises(Refused, match="anna is working on this image now"):
        _open(db_session, tmp_path, user=2)
    db_session.rollback()
    _act(db_session, tmp_path, "drop")
    with pytest.raises(Refused, match="dropped"):
        _open(db_session, tmp_path, user=2)
    db_session.rollback()
    (tmp_path / "images" / "200.jpg").unlink()
    with pytest.raises(Refused, match="gone"):
        _open(db_session, tmp_path, user=2, stem="200")
    with pytest.raises(UnknownImage):
        _open(db_session, tmp_path, stem="999")


@pytest.mark.parametrize("meanwhile", [None, "edit", "undone"])
def test_an_opened_image_after_the_lease_lapsed(db_session, tmp_path, meanwhile):
    _two(db_session, tmp_path)
    _act(db_session, tmp_path, "clear")
    _open(db_session, tmp_path)
    later = NOW + datetime.timedelta(seconds=500)
    if meanwhile:
        _open(db_session, tmp_path, user=2, now=later)
        _act(db_session, tmp_path, "edit", [{"kpts": [[50.0, 60.0, 2]] * 15}], user=2, task=OPEN)
        if meanwhile == "undone":
            undo_last(db_session, "a", tmp_path, OPEN, 2, None, later, 180)
            db_session.query(Lease).filter_by(user_id=2).update({"released_at": later})
            db_session.commit()
    files = _files(tmp_path)

    def submit():
        apply_action(db_session, "a", tmp_path, "100", OPEN, 1, "drop", now=later)

    if meanwhile is None:
        submit()
        assert _row_of(db_session)["deleted"] is True
    else:
        with pytest.raises(Refused, match="no longer have this image open"):
            submit()
        assert _files(tmp_path) == files


def test_a_submit_outside_a_queue_needs_the_image_to_be_open(db_session, tmp_path):
    _two(db_session, tmp_path)
    before = _files(tmp_path)
    acquire_ahead(db_session, "a", "all", 1, NOW, 180)      # which they have not seen
    sweep_expired(db_session, NOW + datetime.timedelta(seconds=500))
    with pytest.raises(Refused, match="open it again"):
        _act(db_session, tmp_path, "clear", task=OPEN)
    db_session.rollback()
    _open(db_session, tmp_path)
    _act(db_session, tmp_path, "keep", task=OPEN)
    with pytest.raises(Refused, match="open it again"):               # from a second tab
        _act(db_session, tmp_path, "clear", task=OPEN)
    assert _files(tmp_path) == {**before, "reviewed_keep.txt": b"100\n"}


# --- images taken ahead ----------------------------------------------------

@pytest.mark.parametrize("action", ["keep", "drop", "clear", "unsure"])
def test_an_action_takes_an_image_that_is_only_held_ahead(db_session, tmp_path, action):
    _two(db_session, tmp_path)
    assert acquire_ahead(db_session, "a", "all", 1, NOW, 180) == "100"
    _act(db_session, tmp_path, action, user=2)
    assert _live(db_session) == {}
    assert acquire(db_session, "a", "all", 1, NOW, 180) == "200"


def test_a_refused_or_failed_action_leaves_the_image_ahead(db_session, tmp_path, monkeypatch):
    _two(db_session, tmp_path)
    acquire_ahead(db_session, "a", "all", 1, NOW, 180)

    def full_disk(*_args):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(fswriter, "append_keep", full_disk)
    with pytest.raises(OSError):
        _act(db_session, tmp_path, "clear", user=2)
    db_session.rollback()
    assert _live(db_session) == {"100": (1, "all", True)}


@pytest.mark.parametrize("user", [1, 2])
def test_undo_takes_an_image_that_is_only_held_ahead(db_session, tmp_path, user):
    # An image with a question goes straight into the queue of questions.
    _two(db_session, tmp_path)
    _act(db_session, tmp_path, "unsure")
    assert acquire_ahead(db_session, "a", "unsure", user, NOW, 180) == "100"
    _img, lease_id, _action = _undo(db_session, tmp_path)
    assert _live(db_session) == {"100": (1, "all", False)}
    assert db_session.get(Lease, lease_id).released_at is None
    assert _question(db_session) == (None, None, None)


def test_undo_ends_the_lease_of_another_tab(db_session, tmp_path):
    # That one shows the image as it was before.
    _two(db_session, tmp_path)
    _act(db_session, tmp_path, "clear")
    stale = _open(db_session, tmp_path)[1]
    fresh = _undo(db_session, tmp_path)[1]
    assert heartbeat(db_session, stale, NOW, 180) is False
    assert heartbeat(db_session, fresh, NOW, 180) is True
