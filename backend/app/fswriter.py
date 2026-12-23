import json
import shutil
import threading
from pathlib import Path
from app.atomic import atomic_write
from app.dataset import (BAD_LIST, KEEP_LIST, LISTS, MODEL_LIST, append_line,
                         insert_lines, prune_stems, stem_lines)
from app.dataset_paths import (TRASH, image_path, is_image, is_safe_stem,
                               label_path, repo_rel_image, repo_rel_label,
                               safe_shard, trash_image_path, trash_label_path,
                               trash_lists_path)

# Serializes all filesystem writes within ONE process; deploy must run uvicorn --workers 1.
# Row locks come first: whoever holds this must not wait for one.
_lock = threading.Lock()

_sink = None


def set_change_sink(fn) -> None:
    """Install a callback fired for every mutation, or None to disable.

    Module-level state, deliberately: the alternative was threading a session
    through actions.py, jobs.py and main.py. Tests inject a fake and restore it.
    """
    global _sink
    _sink = fn


def _record(dataset_dir, path: str, op: str) -> None:
    if _sink is not None:
        _sink(dataset_dir, path, op)


def is_valid_stem(stem) -> bool:
    return is_safe_stem(stem)


def _safe_stem(stem: str) -> str:
    if not is_valid_stem(stem):
        raise ValueError(f"invalid stem: {stem!r}")
    return stem


def _write_or_remove(path: Path, data: bytes | None) -> None:
    if data is None:
        path.unlink(missing_ok=True)
    else:
        path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write(path, data)


def read_label(dataset_dir: Path, shard: str, stem: str) -> bytes | None:
    """The label file as it is, or None without one."""
    _safe_stem(stem)
    try:
        return label_path(dataset_dir, shard, stem).read_bytes()
    except FileNotFoundError:
        return None


def put_label(dataset_dir: Path, shard: str, stem: str, data: bytes | None) -> None:
    """Make the label file exactly `data`; None removes it."""
    with _lock:
        old = read_label(dataset_dir, shard, stem)
        if data == old:
            return
        p = label_path(dataset_dir, shard, stem)
        _write_or_remove(p, data)
        try:
            _record(dataset_dir, repo_rel_label(shard, stem),
                    "delete" if data is None else "add")
        except Exception:
            # The hub would never hear of this change; better not to have it.
            _write_or_remove(p, old)
            raise


def write_label(dataset_dir: Path, shard: str, stem: str, text: str) -> None:
    put_label(dataset_dir, shard, stem, text.encode("utf-8", "surrogateescape"))


def clear_label(dataset_dir: Path, shard: str, stem: str) -> None:
    put_label(dataset_dir, shard, stem, b"")


def append_keep(dataset_dir: Path, stem: str) -> None:
    with _lock:
        _safe_stem(stem)
        append_line(Path(dataset_dir) / KEEP_LIST, stem)
        _record(dataset_dir, KEEP_LIST, "add")


def remove_keep(dataset_dir: Path, stem: str) -> None:
    with _lock:
        _safe_stem(stem)
        prune_stems(Path(dataset_dir) / KEEP_LIST, {stem})
        _record(dataset_dir, KEEP_LIST, "add")


def prune_from_lists(dataset_dir: Path, stem: str) -> None:
    with _lock:
        _safe_stem(stem)
        for name in (BAD_LIST, MODEL_LIST):
            prune_stems(Path(dataset_dir) / name, {stem})
            _record(dataset_dir, name, "add")


def list_lines(dataset_dir: Path, stem: str) -> dict:
    """{list file: its lines about `stem`}, for insert_lines to put back."""
    return {name: lines for name in LISTS
            if (lines := stem_lines(Path(dataset_dir) / name, stem))}


def _move(pairs) -> None:
    """Move every (from, to), or none of them."""
    done = []
    try:
        for src, dst in pairs:
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(src), str(dst))
            done.append((src, dst))
    except OSError:
        for src, dst in done:
            shutil.move(str(dst), str(src))
        raise


def move_to_trash(dataset_dir: Path, shard: str, stem: str) -> bool:
    """Move an image and its label into the trash; True if the image moved.

    False means the image was not where ``shard`` said it was -- a wrong shard
    on a sharded dataset looks exactly like this. A caller that reports the
    deletion as done on a False has told the operator something untrue, so the
    answer is returned rather than swallowed.
    """
    with _lock:
        _safe_stem(stem)
        img, lbl = image_path(dataset_dir, shard, stem), label_path(dataset_dir, shard, stem)
        if not img.exists():
            return False
        lists = trash_lists_path(dataset_dir, shard, stem)
        # Only what is there: a delete for a path the repo never had fails the
        # ENTIRE commit on HuggingFace (404).
        pairs = [(img, lists.with_name(img.name))]
        paths = [repo_rel_image(shard, stem, img.suffix)]
        if lbl.exists():
            pairs.append((lbl, trash_label_path(dataset_dir, shard, stem)))
            paths.append(repo_rel_label(shard, stem))
        # On record before anything moves. The other way round, a database error
        # in between leaves the image on the hub without its label, and it
        # trains as background.
        for path in paths:
            _record(dataset_dir, path, "delete")
        try:
            # An older image of this name may be in the trash; its label and
            # list lines must not end up with this one.
            _drop_trashed(dataset_dir, shard, stem)
            if entries := list_lines(dataset_dir, stem):
                _write_or_remove(lists, json.dumps(entries).encode())
            _move(pairs)
        except OSError:
            for path in paths:
                _record(dataset_dir, path, "add")
            raise
        return True


def restore_from_trash(dataset_dir: Path, shard: str, stem: str) -> bool:
    """Undo move_to_trash and prune_from_lists; False if it is not in the trash.

    FileExistsError if another file has taken the place of the image or label.
    """
    with _lock:
        _safe_stem(stem)
        timg = trash_image_path(dataset_dir, shard, stem)
        if not timg.exists():
            return False
        lbl = label_path(dataset_dir, shard, stem)
        for path in (image_path(dataset_dir, shard, stem), lbl):
            if path.exists():
                raise FileExistsError(str(path.relative_to(dataset_dir)))
        paths = [repo_rel_image(shard, stem, timg.suffix)]
        pairs = [(timg, Path(dataset_dir) / paths[0])]
        tlbl = trash_label_path(dataset_dir, shard, stem)
        if tlbl.exists():
            pairs.append((tlbl, lbl))
            paths.append(repo_rel_label(shard, stem))
        _move(pairs)
        try:
            for path in paths:
                _record(dataset_dir, path, "add")
        except Exception:
            _move([(dst, src) for src, dst in pairs])
            raise
        lists = trash_lists_path(dataset_dir, shard, stem)
        try:
            entries = json.loads(lists.read_text())
        except (OSError, ValueError):
            entries = {}
        for name in LISTS:
            if insert_lines(Path(dataset_dir) / name, stem, entries.get(name, [])):
                _record(dataset_dir, name, "add")
        lists.unlink(missing_ok=True)
        return True


def _trash_shards(dataset_dir: Path):
    td = Path(dataset_dir) / TRASH
    if not td.is_dir():
        return
    yield ""
    for entry in td.iterdir():
        if entry.is_dir():
            try:
                yield safe_shard(entry.name)
            except ValueError:
                continue


def _trash_entries(dataset_dir: Path):
    """Yield (shard, stem) for everything currently in the trash."""
    for shard in _trash_shards(dataset_dir):
        for f in (Path(dataset_dir) / TRASH / shard).iterdir():
            if f.is_file() and is_image(f.name):
                yield shard, f.stem


def list_trash(dataset_dir: Path) -> list:
    return sorted(stem for _shard, stem in _trash_entries(dataset_dir))


def find_in_trash(dataset_dir: Path, stem: str, likely: str = "") -> str | None:
    """The shard a trashed image came from, or None. `likely` is tried first."""
    _safe_stem(stem)
    for shard in (likely, *_trash_shards(dataset_dir)):
        if trash_image_path(dataset_dir, shard, stem).exists():
            return shard
    return None


def write_bad_labels(dataset_dir, lines) -> None:
    with _lock:
        atomic_write(Path(dataset_dir) / BAD_LIST, "".join(f"{line}\n" for line in lines))
        _record(dataset_dir, BAD_LIST, "add")


def record_added(dataset_dir: Path, images) -> None:
    """Report images (shard, stem) that somebody put into the dataset by hand."""
    for shard, stem in images:
        img = image_path(dataset_dir, shard, stem)
        _record(dataset_dir, repo_rel_image(shard, stem, img.suffix), "add")
        if label_path(dataset_dir, shard, stem).exists():
            _record(dataset_dir, repo_rel_label(shard, stem), "add")


def _drop_trashed(dataset_dir: Path, shard: str, stem: str) -> bool:
    trash_lists_path(dataset_dir, shard, stem).unlink(missing_ok=True)
    removed = False
    for p in (trash_image_path(dataset_dir, shard, stem),
              trash_label_path(dataset_dir, shard, stem)):
        if p.exists():
            p.unlink()
            removed = True
    return removed


def purge_trash(dataset_dir: Path, *, shard: str = "", stem: str | None = None) -> int:
    """Delete one trashed stem, or -- with no stem -- the entire trash.

    ``shard`` is keyword-only. Positionally, ``purge_trash(dd, "003")`` reads
    as "purge shard 003" and never meant that: with no stem the whole trash
    goes, across every shard. Keyword-only also turns a stale call written
    against the old ``(dataset_dir, stem)`` signature into a TypeError rather
    than a silent purge-everything, and the guard below rejects the one
    spelling that survives it.
    """
    with _lock:
        if stem is not None:
            _safe_stem(stem)
            targets = [(shard, stem)]
        else:
            if shard:
                raise ValueError(
                    "purge_trash: a shard without a stem would purge the whole "
                    "trash; pass a stem, or drop the shard to mean that")
            targets = list(_trash_entries(dataset_dir))
        return sum(_drop_trashed(dataset_dir, sh, st) for sh, st in targets)
