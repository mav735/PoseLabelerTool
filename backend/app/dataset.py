import logging
import re
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from PIL import Image as PILImage
from sqlalchemy import String, any_, literal, select
from sqlalchemy.dialects.postgresql import ARRAY, insert

from app.atomic import atomic_write
from app.dataset_paths import (find_images, image_path, iter_image_files,
                               label_path, repo_rel_label)
from app.models import Image

log = logging.getLogger(__name__)

KEEP_LIST = "reviewed_keep.txt"
MODEL_LIST = "model_labeled.txt"
BAD_LIST = "bad_labels.txt"
LISTS = (KEEP_LIST, MODEL_LIST, BAD_LIST)

_SCORED = re.compile(r"(.+?)\s+(-?\d+\.\d+)(?:\s+(.*))?")


def _entry(line: str, whole: bool) -> tuple[set, float | None, str | None]:
    """The stem, score and reason of one line: "100" or "100 0.62 kd=0.31".

    A stem may contain spaces, so the score is what ends it. Without a score it
    is the whole line in reviewed_keep.txt, which only the app writes. In the
    other lists the rest may be a remark, so both readings are returned.
    """
    line = line.strip()
    scored = _SCORED.fullmatch(line)
    if scored:
        return {scored[1]}, float(scored[2]), scored[3]
    if whole or not line:
        return {line}, None, None
    first, *rest = line.split(None, 1)
    return {line, first}, None, rest[0] if rest else None


def _names(line: str, path) -> set:
    return _entry(line, Path(path).name == KEEP_LIST)[0]


def _read_list(path) -> list[str]:
    """Lines with their endings. Bytes that are not UTF-8 survive a rewrite."""
    try:
        data = Path(path).read_bytes()
    except FileNotFoundError:
        return []
    return data.decode("utf-8", "surrogateescape").splitlines(keepends=True)


def _write_list(path, lines) -> None:
    atomic_write(path, "".join(lines).encode("utf-8", "surrogateescape"))


def printable(text: str) -> str:
    """Text from a file in a form Postgres accepts."""
    return text.encode("utf-8", "replace").decode().replace("\0", "")


def read_stem_list(path: Path) -> set:
    return {name for line in _read_list(path) if line.strip() for name in _names(line, path)}


def read_flags(path: Path) -> dict:
    """{stem: (score, reason)} from a list written by the oracle."""
    out = {}
    for line in _read_list(path):
        if line.strip():
            names, score, reason = _entry(line, whole=False)
            out.update(dict.fromkeys(names, (score, printable(reason) if reason else None)))
    return out


def stem_lines(path: Path, stem: str) -> list:
    """[position, line] of every line about `stem`."""
    return [[i, line] for i, line in enumerate(_read_list(path))
            if stem in line and stem in _names(line, path)]


def append_line(path: Path, stem: str):
    insert_lines(path, stem, [[None, stem]])


def insert_lines(path: Path, stem: str, entries: list) -> bool:
    """Put lines about `stem` back where they were, unless it has one already."""
    if not entries or stem_lines(path, stem):
        return False
    lines = _read_list(path)
    if lines and not lines[-1].endswith("\n"):
        lines[-1] += "\n"
    for position, line in entries:
        line = line if line.endswith("\n") else f"{line}\n"
        lines.insert(len(lines) if position is None else position, line)
    _write_list(path, lines)
    return True


def prune_stems(path: Path, stems: set) -> bool:
    lines = _read_list(path)
    kept = [line for line in lines
            if not any(stem in line for stem in stems) or stems.isdisjoint(_names(line, path))]
    if len(kept) == len(lines):
        return False
    _write_list(path, kept)
    return True


def image_dims(path: Path):
    """The size as displayed: browsers and the trainer apply the EXIF orientation."""
    try:
        with PILImage.open(path) as im:
            w, h = im.size
            try:
                sideways = im.getexif().get(0x0112) in (5, 6, 7, 8)
            except Exception:
                sideways = False
            return (h, w) if sideways else (w, h)
    except Exception:
        return (0, 0)


def image_stems(dataset_dir) -> list:
    stems = [stem for _shard, stem in iter_image_files(dataset_dir)]
    stems.sort(key=lambda s: (0, int(s)) if s.isdigit() else (1, s))
    return stems


def read_lists(dataset_dir) -> tuple[set, set, dict]:
    d = Path(dataset_dir)
    return (read_stem_list(d / KEEP_LIST), read_stem_list(d / MODEL_LIST),
            read_flags(d / BAD_LIST))


def file_state(dataset_dir, shard: str, stem: str, lists) -> tuple[dict, str | None]:
    """The Image columns that the files decide, and what is wrong with the label."""
    approved, model_labeled, bad = lists
    problem, data = None, b""
    try:
        data = label_path(dataset_dir, shard, stem).read_bytes()
        data.decode("utf-8")
    except FileNotFoundError:
        pass
    except OSError as e:
        problem = f"cannot be opened: {e.strerror}"
    except UnicodeDecodeError:
        problem = "not a text file"
    score, reason = bad.get(stem, (None, None))
    return {"shard": shard, "deleted": False, "has_label": data.strip() != b"",
            "approved": stem in approved, "in_model_labeled": stem in model_labeled,
            "in_bad_labels": stem in bad, "flag_score": score, "flag_reason": reason}, problem


_COLUMNS = (Image.stem, Image.shard, Image.deleted, Image.has_label, Image.approved,
            Image.in_model_labeled, Image.in_bad_labels, Image.flag_score,
            Image.flag_reason, Image.width, Image.height)


def scan(session, dataset: str, dataset_dir: Path) -> dict:
    """Bring the image rows in line with the files.

    People keep working meanwhile, so what is read first only tells which rows
    may need a change. Those are then locked, which waits for any action on
    them to finish, and read again from the files before they are written.
    """
    from app import fswriter      # it imports this module

    dataset_dir = Path(dataset_dir)
    images, left_out = find_images(dataset_dir)
    rows = {row.stem: row for row in
            session.execute(select(*_COLUMNS).where(Image.dataset == dataset))}
    lists = read_lists(dataset_dir)

    def look(image):
        values, problem = file_state(dataset_dir, *image, lists)
        row = rows.get(image[1])
        if row is None or not row.width:
            values["width"], values["height"] = image_dims(image_path(dataset_dir, *image))
        return values, problem

    with ThreadPoolExecutor(8) as pool:
        seen = dict(zip(images, pool.map(look, images)))

    new, changed, problems = [], [], [(path, reason) for path, _n, reason in left_out]
    for (shard, stem), (values, problem) in seen.items():
        row = rows.get(stem)
        if row is None:
            new.append({"dataset": dataset, "stem": stem, **values})
        elif any(getattr(row, k) != v for k, v in values.items()):
            changed.append(stem)
        if problem:
            problems.append((repo_rel_label(shard, stem), problem))
        if values.get("width") == 0:
            path = image_path(dataset_dir, shard, stem).relative_to(dataset_dir)
            problems.append((str(path), "the image cannot be opened"))
    shards = {stem: shard for shard, stem in images}
    changed += [stem for stem, row in rows.items() if stem not in shards and not row.deleted]

    added = [(row["shard"], row["stem"]) for row in new]
    if changed:
        locked = session.scalars(
            select(Image).where(Image.dataset == dataset,
                                Image.stem == any_(literal(changed, ARRAY(String))))
            .order_by(Image.stem).with_for_update()
            .execution_options(populate_existing=True)).all()
        lists = read_lists(dataset_dir)
        for row in locked:
            image = (shards.get(row.stem, row.shard), row.stem)
            if not image_path(dataset_dir, *image).exists():
                row.deleted = True
                continue
            if row.deleted:
                added.append(image)
            values = {**seen[image][0]} if image in seen else {}
            values.update(file_state(dataset_dir, *image, lists)[0])
            for column, value in values.items():
                setattr(row, column, value)
        session.flush()
    if new:
        session.execute(insert(Image).on_conflict_do_nothing(), new)
    # What appears next to known images was put there by hand, and the hub does
    # not have it. The first scan sees what a download has just brought.
    if rows:
        fswriter.record_added(dataset_dir, added)
    session.commit()

    if problems:
        log.warning("scan of %s: %d problems: %s", dataset, len(problems),
                    printable("; ".join(f"{path}: {why}" for path, why in problems[:20])))
    states = [values for values, _problem in seen.values()]
    return {"scanned": len(images),
            "approved": sum(v["approved"] for v in states),
            "model_labeled": sum(v["in_model_labeled"] for v in states),
            "bad": sum(v["in_bad_labels"] for v in states),
            "skipped": sum(n for _f, n, _why in left_out),
            "problems": [{"file": printable(path), "reason": why}
                         for path, why in problems[:200]]}
