"""The only place that builds paths inside a dataset directory.

A dataset is either flat (``images/100.jpg``) or sharded one level deep
(``images/000/100.jpg``). ``shard == ""`` means flat. Every caller goes
through here so the two shapes are handled in exactly one place, and so are the
spellings of the image extension: callers name an image by its stem alone.
"""
import os
import re
from itertools import product
from pathlib import Path
from typing import Iterator

IMAGES = "images"
LABELS = "labels"
TRASH = ".trash"

# A shard is one path component: a directory name, never a path.
_SHARD_RE = re.compile(r"^[A-Za-z0-9_-]{1,8}$")

# So is a stem. It never starts with a dot or a space and never ends with a
# space; 128 is the width of the database column.
_STEM_RE = re.compile(r"[\w-](?:[\w.\- ]{0,126}[\w.\-])?")

_EXTS = (".jpg", ".jpeg", ".png")
# Every letter case, the common spellings first.
_SPELLINGS = tuple(dict.fromkeys(
    [*_EXTS, *map(str.upper, _EXTS),
     *("".join(p) for ext in _EXTS for p in product(*zip(ext, ext.upper())))]))


def is_safe_stem(stem) -> bool:
    return isinstance(stem, str) and _STEM_RE.fullmatch(stem) is not None


def safe_shard(shard: str) -> str:
    if shard == "":
        return ""
    if not isinstance(shard, str) or _SHARD_RE.fullmatch(shard) is None:
        raise ValueError(f"invalid shard: {shard!r}")
    return shard


def _under(dataset_dir, top: str, shard: str, name: str) -> Path:
    safe_shard(shard)
    base = Path(dataset_dir) / top
    return (base / shard / name) if shard else (base / name)


def _find_image(dataset_dir, top: str, shard: str, stem: str) -> Path:
    """The image file, whatever its extension; the .jpg path if there is none."""
    jpg = _under(dataset_dir, top, shard, f"{stem}.jpg")
    if not jpg.exists():
        for ext in _SPELLINGS[1:]:
            p = jpg.with_name(stem + ext)
            if p.exists():
                return p
    return jpg


def image_path(dataset_dir, shard: str, stem: str) -> Path:
    return _find_image(dataset_dir, IMAGES, shard, stem)


def label_path(dataset_dir, shard: str, stem: str) -> Path:
    return _under(dataset_dir, LABELS, shard, f"{stem}.txt")


def trash_image_path(dataset_dir, shard: str, stem: str) -> Path:
    return _find_image(dataset_dir, TRASH, shard, stem)


def trash_label_path(dataset_dir, shard: str, stem: str) -> Path:
    return _under(dataset_dir, TRASH, shard, f"{stem}.txt")


def trash_lists_path(dataset_dir, shard: str, stem: str) -> Path:
    """The list lines a trashed image had, kept next to it for the restore."""
    return _under(dataset_dir, TRASH, shard, f"{stem}.json")


def repo_rel_image(shard: str, stem: str, ext: str = ".jpg") -> str:
    """The image's path INSIDE the repo. Always forward slashes: this is a
    repo key, not a filesystem path, and it must be identical on any OS."""
    s = safe_shard(shard) if shard else ""
    return f"images/{s}/{stem}{ext}" if s else f"images/{stem}{ext}"


def repo_rel_label(shard: str, stem: str) -> str:
    """The label's path INSIDE the repo. Always forward slashes: this is a
    repo key, not a filesystem path, and it must be identical on any OS."""
    s = safe_shard(shard) if shard else ""
    return f"labels/{s}/{stem}.txt" if s else f"labels/{stem}.txt"


def is_image(name: str) -> bool:
    return os.path.splitext(name)[1].lower() in _EXTS


def find_images(dataset_dir) -> tuple[list, list]:
    """Every image the app can serve, and what it has to leave out.

    Returns ``[(shard, stem)]`` and ``[(path, number of images, reason)]``. A
    stem names an image everywhere (database, URLs, list files, label file), so
    of two images with the same stem only the first can be used.
    """
    base = Path(dataset_dir) / IMAGES
    if not base.is_dir():
        return [], []
    found, left_out = {}, []
    folders = [("", base)]
    for entry in sorted(os.scandir(base), key=lambda e: e.name):
        if not entry.is_dir():
            continue
        if _SHARD_RE.fullmatch(entry.name):
            folders.append((entry.name, entry.path))
        elif n := sum(map(is_image, os.listdir(entry.path))):
            left_out.append((f"{IMAGES}/{entry.name}/", n,
                             "a folder name can have up to 8 letters, digits, - or _"))
    for shard, folder in folders:
        with os.scandir(folder) as entries:
            names = sorted(e.name for e in entries if e.is_file())
        for name in names:
            stem = os.path.splitext(name)[0]
            rel = "/".join(filter(None, (IMAGES, shard, name)))
            if not is_image(name):
                left_out.append((rel, 1, "not a .jpg or .png image"))
            elif not is_safe_stem(stem):
                left_out.append((rel, 1, "the name is too long or has unsupported characters"))
            elif stem in found:
                left_out.append((rel, 1, f"same name as {found[stem][1]}"))
            else:
                found[stem] = (shard, rel)
    return [(shard, stem) for stem, (shard, _rel) in found.items()], left_out


def iter_image_files(dataset_dir) -> Iterator[tuple[str, str]]:
    """Yield (shard, stem) for every image, flat or one level of shard."""
    yield from find_images(dataset_dir)[0]
