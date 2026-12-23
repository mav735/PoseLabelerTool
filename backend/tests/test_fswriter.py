import pytest
from pathlib import Path
from PIL import Image as PILImage
from app import fswriter
from app.atomic import atomic_write


def _ds(root: Path):
    (root / "images").mkdir(parents=True)
    (root / "labels").mkdir(parents=True)
    PILImage.new("RGB", (640, 640)).save(root / "images" / "100.jpg")
    (root / "labels" / "100.txt").write_text("0 0.5 0.5 0.1 0.2\n")
    (root / "model_labeled.txt").write_text("100 0.9 r\n200 0.8 r\n")
    (root / "bad_labels.txt").write_text("100 0.7 r\n")
    return root


def test_write_and_clear_label(tmp_path):
    _ds(tmp_path)
    fswriter.write_label(tmp_path, "", "100", "0 0.1 0.1 0.2 0.2\n")
    assert (tmp_path / "labels" / "100.txt").read_text() == "0 0.1 0.1 0.2 0.2\n"
    fswriter.clear_label(tmp_path, "", "100")
    assert (tmp_path / "labels" / "100.txt").read_text() == ""


def test_append_keep_dedups(tmp_path):
    _ds(tmp_path)
    fswriter.append_keep(tmp_path, "100")
    fswriter.append_keep(tmp_path, "100")
    assert (tmp_path / "reviewed_keep.txt").read_text() == "100\n"


def test_prune_from_lists(tmp_path):
    _ds(tmp_path)
    fswriter.prune_from_lists(tmp_path, "100")
    assert (tmp_path / "model_labeled.txt").read_text() == "200 0.8 r\n"
    assert (tmp_path / "bad_labels.txt").read_text() == ""


def test_move_to_trash_and_restore(tmp_path):
    _ds(tmp_path)
    fswriter.move_to_trash(tmp_path, "", "100")
    assert not (tmp_path / "images" / "100.jpg").exists()
    assert not (tmp_path / "labels" / "100.txt").exists()
    assert (tmp_path / ".trash" / "100.jpg").exists()
    assert (tmp_path / ".trash" / "100.txt").exists()
    assert fswriter.list_trash(tmp_path) == ["100"]
    assert fswriter.restore_from_trash(tmp_path, "", "100") is True
    assert (tmp_path / "images" / "100.jpg").exists()
    assert (tmp_path / "labels" / "100.txt").exists()
    assert fswriter.list_trash(tmp_path) == []


def test_move_to_trash_reports_whether_anything_moved(tmp_path):
    _ds(tmp_path)   # flat: images/100.jpg
    assert fswriter.move_to_trash(tmp_path, "003", "100") is False   # wrong shard
    assert (tmp_path / "images" / "100.jpg").exists()
    assert fswriter.move_to_trash(tmp_path, "", "999") is False      # no such image
    assert fswriter.move_to_trash(tmp_path, "", "100") is True


def test_restore_missing_returns_false(tmp_path):
    _ds(tmp_path)
    assert fswriter.restore_from_trash(tmp_path, "", "999") is False


def test_purge_one_and_all(tmp_path):
    _ds(tmp_path)
    PILImage.new("RGB", (10, 10)).save(tmp_path / "images" / "200.jpg")
    (tmp_path / "labels" / "200.txt").write_text("x")
    fswriter.move_to_trash(tmp_path, "", "100")
    fswriter.move_to_trash(tmp_path, "", "200")
    assert fswriter.purge_trash(tmp_path, shard="", stem="100") == 1
    assert not (tmp_path / ".trash" / "100.jpg").exists()
    assert fswriter.list_trash(tmp_path) == ["200"]
    assert fswriter.purge_trash(tmp_path) == 1
    assert fswriter.list_trash(tmp_path) == []


def test_accepts_underscore_stem(tmp_path):
    _ds(tmp_path)
    PILImage.new("RGB", (640, 640)).save(tmp_path / "images" / "1_00000297.jpg")
    (tmp_path / "labels" / "1_00000297.txt").write_text("0 0.5 0.5 0.1 0.2\n")
    fswriter.move_to_trash(tmp_path, "", "1_00000297")
    assert (tmp_path / ".trash" / "1_00000297.jpg").exists()
    assert fswriter.restore_from_trash(tmp_path, "", "1_00000297") is True
    assert (tmp_path / "images" / "1_00000297.jpg").exists()


def test_rejects_path_traversal_stem(tmp_path):
    _ds(tmp_path)
    for bad in ("../evil", "..\\evil", "a/b", "100;rm", "..", ""):
        with pytest.raises(ValueError):
            fswriter.write_label(tmp_path, "", bad, "x")
        with pytest.raises(ValueError):
            fswriter.move_to_trash(tmp_path, "", bad)
        with pytest.raises(ValueError):
            fswriter.restore_from_trash(tmp_path, "", bad)
        with pytest.raises(ValueError):
            fswriter.purge_trash(tmp_path, shard="", stem=bad)
    assert fswriter.purge_trash(tmp_path) == 0  # purge-all (stem=None) still works


def test_write_and_clear_label_in_a_shard(tmp_path):
    (tmp_path / "labels" / "003").mkdir(parents=True)
    fswriter.write_label(tmp_path, "003", "100", "hello")
    assert (tmp_path / "labels" / "003" / "100.txt").read_text() == "hello"
    fswriter.clear_label(tmp_path, "003", "100")
    assert (tmp_path / "labels" / "003" / "100.txt").read_text() == ""


def test_trash_round_trip_preserves_the_shard(tmp_path):
    (tmp_path / "images" / "003").mkdir(parents=True)
    (tmp_path / "labels" / "003").mkdir(parents=True)
    (tmp_path / "images" / "003" / "100.jpg").write_bytes(b"img")
    (tmp_path / "labels" / "003" / "100.txt").write_text("lbl")

    fswriter.move_to_trash(tmp_path, "003", "100")
    assert not (tmp_path / "images" / "003" / "100.jpg").exists()
    assert (tmp_path / ".trash" / "003" / "100.jpg").read_bytes() == b"img"

    assert fswriter.restore_from_trash(tmp_path, "003", "100") is True
    assert (tmp_path / "images" / "003" / "100.jpg").read_bytes() == b"img"
    assert (tmp_path / "labels" / "003" / "100.txt").read_text() == "lbl"


def test_restore_puts_it_back_in_the_right_shard_not_the_root(tmp_path):
    (tmp_path / "images" / "003").mkdir(parents=True)
    (tmp_path / "images" / "003" / "100.jpg").write_bytes(b"img")
    fswriter.move_to_trash(tmp_path, "003", "100")
    fswriter.restore_from_trash(tmp_path, "003", "100")
    assert not (tmp_path / "images" / "100.jpg").exists()


def test_list_trash_finds_sharded_and_flat(tmp_path):
    (tmp_path / ".trash" / "003").mkdir(parents=True)
    (tmp_path / ".trash" / "003" / "100.jpg").write_bytes(b"x")
    (tmp_path / ".trash" / "200.jpg").write_bytes(b"x")
    assert sorted(fswriter.list_trash(tmp_path)) == ["100", "200"]


def test_purge_one_from_a_shard(tmp_path):
    (tmp_path / ".trash" / "003").mkdir(parents=True)
    (tmp_path / ".trash" / "003" / "100.jpg").write_bytes(b"x")
    (tmp_path / ".trash" / "003" / "100.txt").write_text("x")
    assert fswriter.purge_trash(tmp_path, shard="003", stem="100") == 1
    assert not (tmp_path / ".trash" / "003" / "100.jpg").exists()


def test_purge_all_across_shards(tmp_path):
    (tmp_path / ".trash" / "003").mkdir(parents=True)
    (tmp_path / ".trash" / "003" / "100.jpg").write_bytes(b"x")
    (tmp_path / ".trash" / "200.jpg").write_bytes(b"x")
    assert fswriter.purge_trash(tmp_path) == 2


def test_purge_rejects_a_shard_without_a_stem(tmp_path):
    # purge_trash(dd, "003") reads as "purge shard 003"; it would have purged
    # the whole trash, and under the old signature "003" would have been a stem.
    (tmp_path / ".trash" / "003").mkdir(parents=True)
    (tmp_path / ".trash" / "003" / "100.jpg").write_bytes(b"x")
    (tmp_path / ".trash" / "200.jpg").write_bytes(b"x")
    with pytest.raises(TypeError):
        fswriter.purge_trash(tmp_path, "003")
    with pytest.raises(ValueError):
        fswriter.purge_trash(tmp_path, shard="003")
    assert sorted(fswriter.list_trash(tmp_path)) == ["100", "200"]   # nothing purged


def _fail(*_args, **_kwargs):
    raise OSError(28, "No space left on device")


def test_a_failed_write_leaves_the_old_file(tmp_path, monkeypatch):
    # write_text truncates first. On a full disk that left an empty label, and
    # an empty label trains as "nobody here".
    _ds(tmp_path)
    before = {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()}
    monkeypatch.setattr("os.fsync", _fail)
    for write in (lambda: fswriter.write_label(tmp_path, "", "100", "new"),
                  lambda: fswriter.append_keep(tmp_path, "100"),
                  lambda: fswriter.prune_from_lists(tmp_path, "100"),
                  lambda: fswriter.write_bad_labels(tmp_path, ["200 0.9 r"])):
        with pytest.raises(OSError):
            write()
    assert {p: p.read_bytes() for p in tmp_path.rglob("*") if p.is_file()} == before


def test_atomic_write_keeps_the_mode(tmp_path):
    p = tmp_path / "x.txt"
    p.write_text("old")
    p.chmod(0o664)
    atomic_write(p, "new")
    assert p.read_text() == "new" and p.stat().st_mode & 0o777 == 0o664
    assert list(tmp_path.iterdir()) == [p]


def test_append_keep_to_a_file_without_a_final_newline(tmp_path):
    (tmp_path / "reviewed_keep.txt").write_text("100")
    fswriter.append_keep(tmp_path, "200")
    assert (tmp_path / "reviewed_keep.txt").read_text() == "100\n200\n"
    fswriter.remove_keep(tmp_path, "100")
    assert (tmp_path / "reviewed_keep.txt").read_text() == "200\n"


def test_stems_with_spaces_in_the_lists(tmp_path):
    (tmp_path / "reviewed_keep.txt").write_text("my\n")
    (tmp_path / "bad_labels.txt").write_text("my 0.5000 r\nmy frame 1 0.8123 missed 1 GT\n")
    fswriter.append_keep(tmp_path, "my frame 1")
    fswriter.append_keep(tmp_path, "my frame 1")
    assert (tmp_path / "reviewed_keep.txt").read_text() == "my\nmy frame 1\n"
    fswriter.remove_keep(tmp_path, "my")
    assert (tmp_path / "reviewed_keep.txt").read_text() == "my frame 1\n"
    fswriter.prune_from_lists(tmp_path, "my")
    assert (tmp_path / "bad_labels.txt").read_text() == "my frame 1 0.8123 missed 1 GT\n"


def test_trash_brings_the_list_lines_back_where_they_were(tmp_path):
    _ds(tmp_path)
    fswriter.move_to_trash(tmp_path, "", "100")
    fswriter.prune_from_lists(tmp_path, "100")
    assert fswriter.restore_from_trash(tmp_path, "", "100") is True
    assert (tmp_path / "model_labeled.txt").read_text() == "100 0.9 r\n200 0.8 r\n"
    assert (tmp_path / "bad_labels.txt").read_text() == "100 0.7 r\n"
    assert list((tmp_path / ".trash").iterdir()) == []


@pytest.mark.parametrize("name", ["images/100.jpg", "images/100.png", "labels/100.txt"])
def test_restore_refuses_to_overwrite(tmp_path, name):
    _ds(tmp_path)
    fswriter.move_to_trash(tmp_path, "", "100")
    (tmp_path / name).write_text("newer")
    with pytest.raises(FileExistsError):
        fswriter.restore_from_trash(tmp_path, "", "100")
    assert (tmp_path / name).read_text() == "newer"
    assert fswriter.list_trash(tmp_path) == ["100"]


def test_trashing_a_second_image_of_the_same_name_forgets_the_first(tmp_path):
    _ds(tmp_path)
    fswriter.move_to_trash(tmp_path, "", "100")
    PILImage.new("RGB", (8, 8)).save(tmp_path / "images" / "100.png")       # no label
    (tmp_path / "bad_labels.txt").unlink()
    (tmp_path / "model_labeled.txt").unlink()
    fswriter.move_to_trash(tmp_path, "", "100")
    assert [p.name for p in (tmp_path / ".trash").iterdir()] == ["100.png"]


def test_find_in_trash(tmp_path):
    (tmp_path / ".trash" / "003").mkdir(parents=True)
    (tmp_path / ".trash" / "003" / "100.png").write_bytes(b"x")
    assert fswriter.find_in_trash(tmp_path, "100") == "003"
    assert fswriter.find_in_trash(tmp_path, "100", "001") == "003"
    assert fswriter.find_in_trash(tmp_path, "200") is None
    assert fswriter.list_trash(tmp_path) == ["100"]
