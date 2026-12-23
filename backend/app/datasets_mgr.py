import time
from pathlib import Path
from app.catalog import Catalog
from app.models import Job
from app.sync_state import SYNC_FILE, is_complete, known_revision

# Every table keys on the dataset's name.
NAME_MAX = Job.__table__.c.dataset.type.length

# A dataset's size is a detail on the setup screen, and measuring it means asking
# about every file. A sync or a download rewrites the marker, which renews it.
_SIZE_MAX_AGE = 600.0
_sizes: dict[Path, tuple[float, int | None, int]] = {}


def safe_dataset_path(datasets_root, name: str) -> Path:
    base = Path(datasets_root).resolve()
    if (not name or len(name) > NAME_MAX or name.startswith(".")
            or any(c in name for c in ("..", "/", "\\"))):
        raise ValueError(f"invalid dataset: {name!r}")
    p = (base / name).resolve()
    if base != p and base not in p.parents:
        raise ValueError(f"invalid dataset path: {name!r}")
    # Check case sensitivity: if path exists, name must match on-disk spelling
    if p.exists() and base.is_dir():
        if name not in {c.name for c in base.iterdir()}:
            raise ValueError(f"dataset name case does not match disk: {name!r}")
    return p


def is_ready(path: Path) -> bool:
    return (Path(path) / "images").is_dir() and is_complete(path)


def dir_size(path: Path) -> int:
    total = 0
    for f in Path(path).rglob("*"):
        if f.is_file():
            try:
                total += f.stat().st_size
            except OSError:
                pass
    return total


def cached_size(path: Path) -> int:
    try:
        marker = (path / SYNC_FILE).stat().st_mtime_ns
    except OSError:
        marker = None
    known = _sizes.get(path)
    if known is None or known[1] != marker or time.monotonic() - known[0] > _SIZE_MAX_AGE:
        known = _sizes[path] = (time.monotonic(), marker, dir_size(path))
    return known[2]


def has_content(path: Path) -> bool:
    """Whether there is any image or label file, as opposed to empty folders."""
    return any(f.is_file() for top in ("images", "labels") for f in (Path(path) / top).rglob("*"))


def is_unlinked(path: Path, pending: int) -> bool:
    """Files on disk that nothing ties to a commit of the repo, so that neither a
    sync nor a download is safe.

    An unfinished download counts too once it holds unsynced work. That takes an
    operator editing the marker, but downloading again would destroy the work.
    """
    if known_revision(path) is None:
        return is_ready(path) or has_content(path)
    return pending > 0 and not is_complete(path) and has_content(path)


def discover(datasets_root) -> list[str]:
    root = Path(datasets_root)
    if not root.is_dir():
        return []
    return sorted(p.name for p in root.iterdir()
                  if p.is_dir() and (p / "images").is_dir())


def list_status(datasets_root, cat: Catalog, *, token_present: bool = True) -> list[dict]:
    root = Path(datasets_root)
    entries = {d.name: d for d in cat.datasets}
    names = sorted(set(entries) | set(discover(root)))
    rows = []
    for name in names:
        entry = entries.get(name)
        try:
            path = safe_dataset_path(root, name)
        except ValueError:
            continue
        local = path.is_dir()
        repo = entry.repo if entry else None
        rows.append({
            "name": name,
            "repo": repo,
            "revision": entry.revision if entry else "main",
            "local": local,
            "ready": local and is_ready(path),
            "sync_complete": is_complete(path) if local else True,
            "size_bytes": cached_size(path) if local else 0,
            "auth_required": bool(repo) and not token_present,
        })
    return rows
