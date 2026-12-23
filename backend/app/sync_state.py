"""The `.plt-sync.json` marker that records how a dataset got here.

Written by the download, sync and resolve jobs. Its absence means the dataset
was never downloaded — a purely local one — which is a complete, usable state. A
marker that exists but cannot be read, or says the download did not
finish, means the opposite: we cannot vouch for what is on disk.

Fields:
    revision   the hub commit whose content is on this disk
    completed  the download finished
    diverged   the hub moved on without us; syncing waits for a resolve
    push_id    names the commit we are about to make on top of `revision`, so
               that it is recognised as ours if its answer gets lost
    resolving  the hub commit a resolve is bringing in; until it finishes, the
               disk holds files of both that and `revision`
"""
import json
from pathlib import Path

from app.atomic import atomic_write

SYNC_FILE = ".plt-sync.json"


def read_sync(dataset_dir) -> dict | None:
    p = Path(dataset_dir) / SYNC_FILE
    if not p.is_file():
        return None
    try:
        data = json.loads(p.read_text())
    except (ValueError, OSError):
        return None
    return data if isinstance(data, dict) else None


def _write(dataset_dir, data: dict) -> None:
    p = Path(dataset_dir) / SYNC_FILE
    p.parent.mkdir(parents=True, exist_ok=True)
    atomic_write(p, json.dumps(data, indent=2))


def write_sync(dataset_dir, *, revision: str, completed: bool, diverged: bool = False) -> None:
    """Start over from a known state; `push_id` and `resolving` are dropped."""
    _write(dataset_dir, {"revision": revision, "completed": completed, "diverged": diverged})


def update_sync(dataset_dir, **fields) -> None:
    """Change some fields and leave the others as they are."""
    _write(dataset_dir, {**(read_sync(dataset_dir) or {}), **fields})


def known_revision(dataset_dir) -> str | None:
    """The hub commit this disk is based on, or None when nobody knows."""
    return (read_sync(dataset_dir) or {}).get("revision") or None


def is_complete(dataset_dir) -> bool:
    p = Path(dataset_dir) / SYNC_FILE
    if not p.is_file():
        return True                      # never downloaded; a local dataset
    data = read_sync(dataset_dir)
    if data is None:
        return False                     # unreadable; cannot vouch for it
    return bool(data.get("completed"))


def is_diverged(dataset_dir) -> bool:
    data = read_sync(dataset_dir)
    return bool(data.get("diverged")) if data else False


def mark_diverged(dataset_dir) -> None:
    """Flag the marker without touching revision or completed.

    Divergence is about pushing, not about whether the local tree is usable,
    so `is_complete` must be unaffected.
    """
    update_sync(dataset_dir, diverged=True)
