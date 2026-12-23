"""The body of a resolve job: bring a dataset back in step with its repo.

For a dataset whose repo moved on without us ("diverged"), and for a folder that
was never matched against its repo ("unlinked"). Per file, three versions decide:
the one on disk, the one in the recorded revision (the base; an unlinked folder
has none) and the one on the hub.

- On disk as in the base: untouched here, so take what the hub has now, whether
  that is a newer version or a deletion.
- Anything else on disk is somebody's work. It stays, and is queued for the next
  sync, which pushes it on top of the hub's current head.

People keep labeling meanwhile. Files are fetched into a staging folder first and
put in place in small steps under the filesystem lock, where each decision is
taken again from what is on disk at that moment.

The job can die anywhere and be started again. The marker names the commit being
brought in (`resolving`) from before the first file moves until the last one has,
and the next run finishes that commit first. With a newer one instead, the files
already replaced would match neither version and pass for local work.
"""
import shutil
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

from sqlalchemy import select

from app import fswriter
from app.atomic import replace_file
from app.catalog import load_catalog, repo_entry
from app.dataset import scan
from app.dataset_paths import TRASH
from app.datasets_mgr import is_unlinked, safe_dataset_path
from app.hf.changes import (REPO_PREFIXES, coalesce, is_repo_content, partner,
                            pending_count, pending_rows)
from app.hf.client import HFError, HFNotFound, RemoteFile
from app.hf.download import ProgressSink, files_at, flush_disks
from app.hf.sync import SyncRefused
from app.jobs import stop_if_canceled
from app.models import Image, PendingChange
from app.sync_state import (is_complete, is_diverged, known_revision, read_sync,
                            update_sync, write_sync)

# Files handled per hold of the filesystem lock, which every save waits for.
CHUNK = 100
STAGING = Path(".cache", "plt-incoming")
# The tree walk skips what is not a dataset file, such as a trainer's *.cache.
_SUFFIXES = {".jpg", ".jpeg", ".png", ".txt"}
_NAMED_IN_RESULT, _NAMED_IN_MESSAGE = 50, 3


def nothing_to_resolve(session, ds_dir) -> str | None:
    """Why a resolve makes no sense for this dataset; None when it does."""
    if not Path(ds_dir).is_dir():
        return "This dataset is not downloaded."
    if is_diverged(ds_dir) or is_unlinked(ds_dir, pending_count(session, ds_dir.name)):
        return None
    if not is_complete(ds_dir):
        return "This dataset's download did not finish. Start the download again."
    return "This dataset is in step with its repository; there is nothing to resolve."


def run_resolve(session, cfg, job, client) -> None:
    entry = repo_entry(load_catalog(cfg.catalog_path), job.dataset)
    ds_dir = safe_dataset_path(cfg.datasets_root, job.dataset)
    why = nothing_to_resolve(session, ds_dir)
    if why:
        raise SyncRefused(why)

    counts, conflicts = Counter(), set()
    while True:
        session.commit()            # hold no transaction while the hub answers
        head = client.repo_sha(entry.repo, entry.revision)
        target = (read_sync(ds_dir) or {}).get("resolving") or head
        theirs = files_at(client, entry.repo, target)
        if theirs is None and target != head:
            target, theirs = head, files_at(client, entry.repo, head)
        if theirs is None:
            raise HFNotFound("The repository's current version could not be read.")
        base = known_revision(ds_dir)
        merge = _Merge(job.dataset, ds_dir, theirs,
                       files_at(client, entry.repo, base) if base else None,
                       counts, conflicts)
        update_sync(ds_dir, resolving=target, completed=is_complete(ds_dir))
        merge.run(session, job, client, entry.repo, target)
        _rescan(session, job.dataset, ds_dir)
        flush_disks()
        write_sync(ds_dir, revision=target, completed=True, diverged=target != head)
        if target == head:
            break
    shutil.rmtree(ds_dir / STAGING, ignore_errors=True)

    named = sorted(conflicts)
    job.result = {"revision": target, "fetched": counts["fetch"], "removed": counts["remove"],
                  "queued": counts["queue"], "conflict_count": len(named),
                  "conflicts": named[:_NAMED_IN_RESULT]}
    job.message = _summary(counts, named)
    session.commit()


def _rescan(session, dataset: str, ds_dir) -> None:
    """Show new images to the labelers and withdraw the removed ones. A dataset
    nobody has opened yet is scanned when somebody does."""
    if session.query(Image).filter(Image.dataset == dataset).first() is not None:
        scan(session, dataset, ds_dir)


def _summary(counts: Counter, conflicts: list[str]) -> str:
    text = (f"{counts['fetch']} files fetched, {counts['remove']} removed, "
            f"{counts['queue']} local files queued for the next sync.")
    if conflicts:
        shown = ", ".join(conflicts[:_NAMED_IN_MESSAGE])
        more = len(conflicts) - _NAMED_IN_MESSAGE
        text += (f" Changed on both sides and kept as they are here: {len(conflicts)} ({shown}"
                 + (f" and {more} more" if more > 0 else "") + ").")
    return text


@dataclass
class _Merge:
    dataset: str
    ds_dir: Path
    theirs: dict[str, RemoteFile]
    base: dict[str, RemoteFile] | None          # None: nobody knows
    counts: Counter = field(default_factory=Counter)
    conflicts: set[str] = field(default_factory=set)

    def run(self, session, job, client, repo: str, target: str) -> None:
        pending = coalesce(pending_rows(session, self.dataset))
        todo = {p: self.decide(p, pending) for p in self.theirs.keys() | self._local_files()}
        todo = {p: action for p, action in todo.items() if action != "same"}
        while todo:
            self._stage([p for p, action in todo.items() if action == "fetch"],
                        session, job, client, repo, target)
            todo = self._apply(sorted(todo, key=lambda p: _order(p, todo[p])),
                               session, job, target)

    def decide(self, path: str, pending: dict[str, str]) -> str:
        """What becomes of a file: "same" (nothing to do), "fetch" (take the hub's),
        "remove" (follow the hub's deletion), "queue" (local work nobody recorded)
        or "keep" (local work that is recorded, or that we never push)."""
        local, theirs = self.ds_dir / path, self.theirs.get(path)
        here = local.is_file()
        if (theirs.matches(local) if theirs and here else not theirs and not here):
            return "same"
        if path in pending:
            return "keep"
        if not here:
            return "queue" if self._in_trash(path) else "fetch"
        base = (self.base or {}).get(path)
        if base is not None and base.matches(local):
            if theirs is not None:
                return "fetch"
            # Deleted on the hub. If its other half was worked on here, that work
            # needs this file.
            if is_repo_content(path) and pending.get(partner(path)) == "add":
                return "queue"
            return "remove"
        return "queue" if is_repo_content(path) else "keep"

    def _stage(self, paths, session, job, client, repo, target) -> None:
        folder = self.ds_dir / STAGING / target
        paths = [p for p in paths if not (folder / p).is_file()]
        if not paths:
            return
        sink = ProgressSink(session, job, sum(self.theirs[p].size for p in paths))
        try:
            client.fetch_files(repo, target, paths, folder, on_bytes=sink.add)
        finally:
            sink.flush()
        wrong = [p for p in paths if not self.theirs[p].matches(folder / p)]
        for p in wrong:
            (folder / p).unlink(missing_ok=True)
        if wrong:
            raise HFError(f"{len(wrong)} files did not arrive, for example {wrong[0]}. "
                          "Start it again to continue.")

    def _apply(self, paths, session, job, target) -> dict[str, str]:
        """Carry out the decisions; returns what has to be fetched after all."""
        folder, unfetched = self.ds_dir / STAGING / target, {}
        for start in range(0, len(paths), CHUNK):
            stop_if_canceled(session, job)
            chunk = paths[start:start + CHUNK]
            # Get the database connection before the lock, never while holding it:
            # those waiting for the lock may have taken all connections.
            session.connection()
            with fswriter._lock:
                pending = self._pending(session, chunk)
                for path in chunk:
                    action = self.decide(path, pending)
                    if action == "fetch" and not (folder / path).is_file():
                        unfetched[path] = action
                        continue
                    self._carry_out(path, action, folder, pending, session)
                session.commit()
        return unfetched

    def _carry_out(self, path, action, folder, pending, session) -> None:
        local = self.ds_dir / path
        if action in ("queue", "keep") and self._changed_there_too(path, local.is_file()):
            self.conflicts.add(path)
        if action == "fetch":
            local.parent.mkdir(parents=True, exist_ok=True)
            replace_file(folder / path, local)
        elif action == "remove":
            local.unlink()
        elif action == "queue":
            pending[path] = "add" if local.is_file() else "delete"
            session.add(PendingChange(dataset=self.dataset, path=path, op=pending[path]))
            session.flush()
        self.counts[action] += 1

    def _changed_there_too(self, path: str, here: bool) -> bool:
        theirs = self.theirs.get(path)
        if self.base is None:
            return here and theirs is not None
        return theirs != self.base.get(path)

    def _pending(self, session, chunk) -> dict[str, str]:
        paths = set(chunk) | {partner(p) for p in chunk}
        return coalesce(session.scalars(
            select(PendingChange).where(PendingChange.dataset == self.dataset,
                                        PendingChange.path.in_(paths))
            .order_by(PendingChange.id)))

    def _local_files(self) -> set[str]:
        return {f.relative_to(self.ds_dir).as_posix()
                for top in REPO_PREFIXES for f in (self.ds_dir / top).rglob("*")
                if f.suffix in _SUFFIXES and not f.name.startswith(".") and f.is_file()}

    def _in_trash(self, path: str) -> bool:
        """Dropped here, before the folder was linked or without a record of it."""
        return (is_repo_content(path)
                and (self.ds_dir / TRASH / Path(*Path(path).parts[1:])).is_file())


def _order(path: str, action: str) -> tuple[int, str]:
    """An image must never be on disk without its label: it would be shown as
    unlabeled, and saved that way."""
    if path.startswith("labels/"):
        return (2 if action == "remove" else 0), path
    return 1, path
