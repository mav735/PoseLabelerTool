import json
import os
import threading
from pathlib import Path
import pytest
from PIL import Image as PILImage
from app import fswriter, leasing
from app.actions import apply_action
from app.dataset import (read_stem_list, append_line, prune_stems, image_dims, scan, image_stems)
from app.db import make_engine, make_session_factory
from app.models import Image, User
from tests.conftest import TEST_DB


def _make_dataset(root: Path):
    (root / "images").mkdir(parents=True)
    (root / "labels").mkdir(parents=True)
    for stem, w, h, label in [
        ("100", 640, 640, "0 0.5 0.5 0.1 0.2 " + " ".join("0.4 0.3 2" for _ in range(15))),
        ("200", 320, 240, ""),
    ]:
        PILImage.new("RGB", (w, h)).save(root / "images" / f"{stem}.jpg")
        (root / "labels" / f"{stem}.txt").write_text(label)
    (root / "model_labeled.txt").write_text("100 0.9 reason\n")
    (root / "reviewed_keep.txt").write_text("200\n")


def test_read_stem_list(tmp_path):
    p = tmp_path / "l.txt"
    p.write_text("100 0.9 foo\n200\n\n")
    assert read_stem_list(p) == {"100", "200"}


def test_append_line_dedups(tmp_path):
    p = tmp_path / "k.txt"
    append_line(p, "100")
    append_line(p, "100")
    append_line(p, "200")
    assert p.read_text() == "100\n200\n"


def test_prune_stems(tmp_path):
    p = tmp_path / "m.txt"
    p.write_text("100 a\n200 b\n300 c\n")
    prune_stems(p, {"200"})
    assert p.read_text() == "100 a\n300 c\n"


def test_image_dims(tmp_path):
    f = tmp_path / "x.jpg"
    PILImage.new("RGB", (123, 45)).save(f)
    assert image_dims(f) == (123, 45)


def test_scan_reconciles(db_session, tmp_path):
    _make_dataset(tmp_path)
    counts = scan(db_session, "ds", tmp_path)
    assert counts["scanned"] == 2
    i100 = db_session.get(Image, ("ds", "100"))
    assert i100.width == 640 and i100.has_label is True
    assert i100.in_model_labeled is True and i100.approved is False
    i200 = db_session.get(Image, ("ds", "200"))
    assert i200.has_label is False and i200.approved is True


def test_scan_marks_missing_deleted(db_session, tmp_path):
    _make_dataset(tmp_path)
    scan(db_session, "ds", tmp_path)
    (tmp_path / "images" / "100.jpg").unlink()
    scan(db_session, "ds", tmp_path)
    assert db_session.get(Image, ("ds", "100")).deleted is True


def test_scan_is_scoped_to_dataset(db_session, tmp_path):
    for name in ("a", "b"):
        d = tmp_path / name
        (d / "images").mkdir(parents=True)
        (d / "labels").mkdir()
        PILImage.new("RGB", (10, 10)).save(d / "images" / "100.jpg")
    scan(db_session, "a", tmp_path / "a")
    scan(db_session, "b", tmp_path / "b")
    rows = db_session.query(Image).order_by(Image.dataset).all()
    assert [(r.dataset, r.stem) for r in rows] == [("a", "100"), ("b", "100")]


def test_scan_only_marks_its_own_dataset_deleted(db_session, tmp_path):
    (tmp_path / "a" / "images").mkdir(parents=True)
    (tmp_path / "a" / "labels").mkdir()
    db_session.add(Image(dataset="b", stem="999", deleted=False))
    db_session.commit()
    scan(db_session, "a", tmp_path / "a")
    other = db_session.get(Image, ("b", "999"))
    assert other.deleted is False


def _make_sharded(root, shard, stems):
    img = root / "images" / shard
    lbl = root / "labels" / shard
    img.mkdir(parents=True, exist_ok=True)
    lbl.mkdir(parents=True, exist_ok=True)
    for s in stems:
        PILImage.new("RGB", (32, 32)).save(img / f"{s}.jpg")
        (lbl / f"{s}.txt").write_text("")


def test_scan_records_shards(db_session, tmp_path):
    _make_sharded(tmp_path, "000", ["100", "101"])
    _make_sharded(tmp_path, "003", ["300"])
    scan(db_session, "ds", tmp_path)
    rows = {r.stem: r.shard for r in db_session.query(Image).all()}
    assert rows == {"100": "000", "101": "000", "300": "003"}


def test_scan_of_a_flat_dataset_leaves_shard_empty(db_session, tmp_path):
    (tmp_path / "images").mkdir()
    (tmp_path / "labels").mkdir()
    PILImage.new("RGB", (32, 32)).save(tmp_path / "images" / "100.jpg")
    scan(db_session, "ds", tmp_path)
    assert db_session.get(Image, ("ds", "100")).shard == ""


def test_image_stems_finds_sharded_images(tmp_path):
    _make_sharded(tmp_path, "000", ["200", "100"])
    assert image_stems(tmp_path) == ["100", "200"]


def test_scan_updates_the_shard_when_a_file_moves(db_session, tmp_path):
    _make_sharded(tmp_path, "000", ["100"])
    scan(db_session, "ds", tmp_path)
    assert db_session.get(Image, ("ds", "100")).shard == "000"
    # move it to another shard, as a re-download with a changed layout would
    (tmp_path / "images" / "001").mkdir(parents=True)
    (tmp_path / "images" / "000" / "100.jpg").rename(tmp_path / "images" / "001" / "100.jpg")
    scan(db_session, "ds", tmp_path)
    assert db_session.get(Image, ("ds", "100")).shard == "001"


def test_append_line_after_a_missing_final_newline(tmp_path):
    p = tmp_path / "k.txt"
    p.write_text("100")
    append_line(p, "200")
    assert p.read_text() == "100\n200\n"


def test_image_dims_applies_the_exif_orientation(tmp_path):
    f = tmp_path / "x.jpg"
    exif = PILImage.Exif()
    exif[0x0112] = 6
    PILImage.new("RGB", (123, 45)).save(f, exif=exif)
    assert image_dims(f) == (45, 123)


def test_scan_reads_the_flags(db_session, tmp_path):
    _make_dataset(tmp_path)
    (tmp_path / "bad_labels.txt").write_text("100 0.62 iou=0.40 kd=0.310\n200\n")
    scan(db_session, "ds", tmp_path)
    i100, i200 = (db_session.get(Image, ("ds", s)) for s in ("100", "200"))
    assert (i100.in_bad_labels, i100.flag_score, i100.flag_reason) == (True, 0.62, "iou=0.40 kd=0.310")
    assert (i200.in_bad_labels, i200.flag_score, i200.flag_reason) == (True, None, None)


def test_one_bad_file_does_not_block_the_dataset(db_session, tmp_path):
    _make_sharded(tmp_path, "000", ["100", "200", "my frame 1"])
    _make_sharded(tmp_path, "003", ["100", "a(1)", "x" * 129])
    _make_sharded(tmp_path, "validation", ["400", "401"])
    (tmp_path / "labels" / "000" / "200.txt").write_bytes(b"0 0.5 \xff\n")
    (tmp_path / "images" / "003" / "broken.jpg").write_bytes(b"")
    (tmp_path / "images" / "003" / os.fsdecode(b"\xff.jpg")).write_bytes(b"")
    (tmp_path / "bad_labels.txt").write_bytes(b"200 0.5 \xff\0\n")
    result = scan(db_session, "ds", tmp_path)
    rows = {r.stem: r.shard for r in db_session.query(Image).all()}
    assert rows == {"100": "000", "200": "000", "my frame 1": "000", "broken": "003"}
    assert (result["scanned"], result["skipped"], result["bad"]) == (4, 6, 1)
    problems = {p["file"]: p["reason"] for p in result["problems"]}
    assert set(problems) == {
        "images/validation/", "images/003/100.jpg", "images/003/a(1).jpg",
        f"images/003/{'x' * 129}.jpg", "images/003/?.jpg", "images/003/broken.jpg",
        "labels/000/200.txt"}
    assert problems["images/003/100.jpg"] == "same name as images/000/100.jpg"
    assert problems["labels/000/200.txt"] == "not a text file"
    json.dumps(result).encode()


@pytest.fixture()
def queued():
    calls = []
    fswriter.set_change_sink(lambda _dd, path, op: calls.append((path, op)))
    yield calls
    fswriter.set_change_sink(None)


def test_scan_queues_images_added_by_hand(db_session, tmp_path, queued):
    _make_sharded(tmp_path, "000", ["100"])
    scan(db_session, "ds", tmp_path)
    assert queued == []                                 # a download has just brought these
    _make_sharded(tmp_path, "003", ["200"])
    PILImage.new("RGB", (32, 32)).save(tmp_path / "images" / "003" / "300.png")
    scan(db_session, "ds", tmp_path)
    assert sorted(queued) == [("images/003/200.jpg", "add"), ("images/003/300.png", "add"),
                              ("labels/003/200.txt", "add")]
    queued.clear()
    scan(db_session, "ds", tmp_path)
    assert queued == []


def test_scan_does_not_undo_what_people_do_meanwhile(db_session, tmp_path, monkeypatch):
    # The lists and the files are read first and the rows written later. 60
    # actions during a scan of the full set used to be undone.
    from app import dataset
    _make_sharded(tmp_path, "000", ["100", "101", "102", "103"])
    scan(db_session, "ds", tmp_path)
    db_session.add(User(id=1, username="u"))
    db_session.commit()
    db_session.get(Image, ("ds", "103")).approved = True          # stale; a scan corrects it
    db_session.commit()

    engine = make_engine(TEST_DB)
    other = make_session_factory(engine)()
    real = dataset.read_lists

    def work_after_reading(dataset_dir):
        monkeypatch.setattr(dataset, "read_lists", real)
        lists = real(dataset_dir)
        for stem, action in (("100", "keep"), ("101", "drop"), ("102", "clear")):
            apply_action(other, "ds", tmp_path, stem, "all", 1, action)
        return lists

    monkeypatch.setattr(dataset, "read_lists", work_after_reading)
    try:
        scan(db_session, "ds", tmp_path)
    finally:
        other.close()
        engine.dispose()
    db_session.expire_all()
    got = {r.stem: (r.approved, r.deleted) for r in db_session.query(Image).all()}
    assert got == {"100": (True, False), "101": (False, True), "102": (True, False),
                   "103": (False, False)}


def test_scan_waits_for_an_action_in_progress(db_session, tmp_path):
    _make_sharded(tmp_path, "000", ["100"])
    scan(db_session, "ds", tmp_path)
    engine = make_engine(TEST_DB)
    other = make_session_factory(engine)()
    try:
        # Half of a "keep": the list has it, the row does not yet.
        row = leasing.lock_image(other, "ds", "100")
        fswriter.append_keep(tmp_path, "100")
        fswriter.append_keep(tmp_path, "999")
        done = threading.Event()

        def rescan():
            scan(db_session, "ds", tmp_path)
            done.set()

        t = threading.Thread(target=rescan)
        t.start()
        assert not done.wait(0.5)
        fswriter.remove_keep(tmp_path, "100")                  # it failed and was put back
        other.rollback()
        t.join(timeout=30)
    finally:
        other.close()
        engine.dispose()
    db_session.expire_all()
    assert db_session.get(Image, ("ds", "100")).approved is False


def test_scan_picks_up_an_image_put_back_by_hand(db_session, tmp_path, queued):
    _make_sharded(tmp_path, "000", ["100"])
    scan(db_session, "ds", tmp_path)
    fswriter.move_to_trash(tmp_path, "000", "100")
    scan(db_session, "ds", tmp_path)
    assert db_session.get(Image, ("ds", "100")).deleted is True
    queued.clear()
    (tmp_path / ".trash" / "000" / "100.jpg").rename(tmp_path / "images" / "000" / "100.jpg")
    scan(db_session, "ds", tmp_path)
    assert db_session.get(Image, ("ds", "100")).deleted is False
    assert queued == [("images/000/100.jpg", "add")]           # the hub was told to delete it
