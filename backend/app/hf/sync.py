"""The body of a sync job: commit local changes back to the repo.

The marker's `revision` is the hub commit this disk is based on, and it only ever
moves to a commit whose content is here: one of our own. Before each commit the
hub's head must still be that revision. If it is not, somebody else pushed, and a
commit of ours could silently undo their work; syncing stops until a resolve.
"""
import re
import uuid
from pathlib import Path

from sqlalchemy import delete

from app.catalog import DatasetEntry, load_catalog, repo_entry
from app.datasets_mgr import safe_dataset_path
from app.hf.changes import coalesce, partner, pending_rows
from app.hf.client import HFConflict, HFError
from app.jobs import stop_if_canceled
from app.models import PendingChange
from app.sync_state import (is_complete, is_diverged, known_revision, mark_diverged,
                            read_sync, update_sync, write_sync)

# A full 40-character hex commit SHA. Phase 2 allows a catalog `revision` to
# pin a dataset to a commit or a tag; you cannot commit onto anything but a
# branch, so a pinned SHA fails every sync forever. A tag is legitimate and
# indistinguishable from a branch name by shape, so only the SHA case -- the
# one we can actually detect -- is refused.
_COMMIT_SHA_RE = re.compile(r"^[0-9a-f]{40}$", re.IGNORECASE)

# Files per commit. The hub asks for small commits, and a failure then costs one
# of them, not all.
CHUNK = 500


class SyncRefused(Exception):
    """The job would do harm or can never work. The text says why, to the user."""


def refusal(entry: DatasetEntry, ds_dir) -> str | None:
    """Why this dataset cannot be synced as it is now; None when it can."""
    if _COMMIT_SHA_RE.match(entry.revision or ""):
        return ("This dataset is pinned to a commit, and changes can only be sent to a branch. "
                "Set its `revision` in datasets.yaml to a branch.")
    if not Path(ds_dir).is_dir():
        return "This dataset is not downloaded."
    if is_diverged(ds_dir):
        return ("The repository has changed since the last sync. Resolve the dataset first: "
                "that brings the new version in and keeps the work done here.")
    if known_revision(ds_dir) is None:
        return ("This folder was never matched against its repository. Link it first, "
                "so that a sync cannot overwrite newer files there.")
    if not is_complete(ds_dir):
        return "This dataset's download did not finish."
    return None


def run_sync(session, cfg, job, client) -> None:
    # Jobs are durable rows: an operator who hits trouble, flips this off and
    # restarts must not have a queued sync job picked up and committed anyway.
    # getattr so existing configs that omit the field keep working.
    if not getattr(cfg, "sync_enabled", True):
        raise SyncRefused("Syncing is turned off on this server.")
    entry = repo_entry(load_catalog(cfg.catalog_path), job.dataset)
    ds_dir = safe_dataset_path(cfg.datasets_root, job.dataset)
    why = refusal(entry, ds_dir)
    if why:
        raise SyncRefused(why)

    rows = pending_rows(session, job.dataset)
    if not rows:
        job.message = "Nothing to sync."
        session.commit()
        return
    last_id = rows[-1].id
    changes = _with_partners(ds_dir, coalesce(rows))
    paths = sorted(changes, key=lambda p: _order(p, changes[p]))
    job.total = len(paths)
    session.commit()                # hold no transaction while the hub answers

    updated = removed = 0
    for start in range(0, len(paths), CHUNK):
        stop_if_canceled(session, job)
        session.commit()
        chunk = paths[start:start + CHUNK]
        adds, deletes = _push(client, entry, ds_dir, {p: changes[p] for p in chunk})
        updated += adds
        removed += deletes
        # Only what was read above: an edit made since then has a newer row.
        session.execute(delete(PendingChange).where(
            PendingChange.dataset == job.dataset, PendingChange.id <= last_id,
            PendingChange.path.in_(chunk)))
        job.processed = start + len(chunk)
        session.commit()

    job.result = {"adds": updated, "deletes": removed, "revision": known_revision(ds_dir)}
    job.message = (f"{updated} updated, {removed} removed in the repository."
                   if updated or removed else "The repository already had everything.")
    session.commit()


def _with_partners(ds_dir, changes: dict[str, str]) -> dict[str, str]:
    """Complete half recorded drops.

    A drop takes an image and its label away together. If the database failed
    between the two, one was never recorded and would stay on the hub, where an
    image without its label trains as background.
    """
    out = dict(changes)
    for path, op in changes.items():
        other = partner(path)
        if (op == "delete" and other not in changes
                and not (ds_dir / path).exists() and not (ds_dir / other).exists()):
            out[other] = "delete"
    return out


def _order(path: str, op: str) -> tuple[int, str]:
    """Between two commits, the hub must never hold an image without its label."""
    label = path.startswith("labels/")
    if op == "delete":
        return (3 if label else 2), path
    return (0 if label else 1), path


def _push(client, entry, ds_dir, changes: dict[str, str]) -> tuple[int, int]:
    """Bring the hub in line with the disk for these paths, in one commit."""
    for _attempt in range(3):
        parent = _parent(client, entry, ds_dir)
        remote = client.file_info(entry.repo, list(changes), parent)
        adds, deletes = [], []
        for path, op in changes.items():
            local, theirs = Path(ds_dir) / path, remote.get(path)
            if local.is_file():
                # The disk decides: a "delete" whose file is here did not happen.
                if theirs is None or not theirs.matches(local):
                    adds.append((path, str(local)))
            elif op == "delete" and theirs is not None:
                deletes.append(path)
            # Left out: a delete of something the hub does not have, which would
            # fail the whole commit, now and on every retry; and an add whose
            # file vanished without a delete, about which we know nothing.
        if not adds and not deletes:
            return 0, 0

        push_id = (read_sync(ds_dir) or {}).get("push_id")
        if not push_id:
            push_id = uuid.uuid4().hex
            update_sync(ds_dir, push_id=push_id)
        try:
            sha = client.commit(entry.repo, entry.revision, adds, deletes,
                                f"labels: {len(adds)} updated, {len(deletes)} removed",
                                parent_commit=parent, description=f"plt-sync {push_id}")
        except HFConflict:
            # Either somebody pushed a moment ago, or an earlier attempt of ours
            # arrived after all. _parent tells which; then compare again.
            continue
        write_sync(ds_dir, revision=sha, completed=True)
        return len(adds), len(deletes)
    raise HFError("HuggingFace keeps refusing the commit. It will be tried again later.")


def _parent(client, entry, ds_dir) -> str:
    """The commit to build on: the recorded one, if it is still the hub's head.

    When the answer to a commit of ours is lost, the hub is one commit ahead of
    the marker. The id in the commit's description, stored in the marker before
    sending, shows that it is ours. Anything else is somebody else's work: the
    dataset is marked diverged and HFConflict is raised.
    """
    marker = read_sync(ds_dir) or {}
    base = marker["revision"]
    head = client.repo_sha(entry.repo, entry.revision)
    if head != base and marker.get("push_id"):
        ours = client.commit_after(entry.repo, base, head)
        if ours is not None and marker["push_id"] in ours.message:
            base = ours.sha
            write_sync(ds_dir, revision=base, completed=True)
    if head != base:
        mark_diverged(ds_dir)
        raise HFConflict(refusal(entry, ds_dir))
    return base
