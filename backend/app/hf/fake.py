"""An in-memory stand-in for HFClient, so nothing else needs the network.

It keeps the rules of the hub that the sync code depends on: every revision has
its own tree, a commit onto anything but the head is a conflict, and deleting a
path the head does not have fails the whole commit.
"""
import hashlib
from pathlib import Path
from typing import Callable

from app.hf.client import (HFConflict, HFError, HFNotFound, RemoteCommit, RemoteFile,
                           _git_blob_id)


def _remote_file(path: str, blob: bytes) -> RemoteFile:
    lfs = path.endswith((".jpg", ".pt"))
    return RemoteFile(len(blob), _git_blob_id(blob),
                      hashlib.sha256(blob).hexdigest() if lfs else None)


class FakeHFClient:
    def __init__(self, files: dict[str, bytes] | None = None,
                 sha: str = "fakesha", raises: Exception | None = None,
                 fail_after_bytes: int | None = None, has_token: bool = True):
        self.files = dict(files or {})                  # the tree of the head
        self._sha = sha
        self._trees = {sha: self.files}
        self._log = [RemoteCommit(sha, "")]             # oldest first
        self._raises = raises
        self._fail_after = fail_after_bytes
        self.has_token = has_token
        self.snapshot_calls: list[tuple] = []
        self.commits: list[dict] = []

    def push(self, changes: dict[str, bytes | None], message: str = "") -> str:
        """A commit by somebody else. None as content deletes the path."""
        tree = {**self.files, **changes}
        self.files = {p: b for p, b in tree.items() if b is not None}
        self._sha = f"{self._log[0].sha}-{len(self._log)}"
        self._trees[self._sha] = self.files
        self._log.append(RemoteCommit(self._sha, message))
        return self._sha

    def _maybe_raise(self):
        if self._raises is not None:
            raise self._raises

    def _tree(self, revision) -> dict[str, bytes]:
        self._maybe_raise()
        if revision == "main":
            return self.files
        if revision not in self._trees:
            raise HFNotFound(f"no such revision: {revision}")
        return self._trees[revision]

    def file_size(self, repo_id, filename, repo_type="model", revision="main") -> int:
        self._maybe_raise()
        if filename not in self.files:
            raise HFNotFound(f"no such file in repository: {filename}")
        return len(self.files[filename])

    def repo_sha(self, repo_id, revision="main", repo_type="dataset") -> str:
        self._maybe_raise()
        return self._sha

    def list_files(self, repo_id, revision) -> dict[str, RemoteFile]:
        return {p: _remote_file(p, b) for p, b in self._tree(revision).items()}

    def file_info(self, repo_id, paths, revision) -> dict[str, RemoteFile]:
        everything = self.list_files(repo_id, revision)
        return {p: everything[p] for p in paths if p in everything}

    def commit_after(self, repo_id, base, head) -> RemoteCommit | None:
        self._maybe_raise()
        shas = [c.sha for c in self._log]
        if base not in shas or base == head:
            return None
        return self._log[shas.index(base) + 1]

    def snapshot(self, repo_id, revision, local_dir, repo_type="dataset",
                 on_bytes: Callable[[int], None] | None = None,
                 on_files: Callable[[int, int], None] | None = None) -> str:
        tree = self._tree(revision)
        self.snapshot_calls.append((repo_id, revision, str(local_dir), repo_type))
        written = 0
        for name, blob in tree.items():
            if self._fail_after is not None and written >= self._fail_after:
                raise HFError("fake transfer interrupted")
            self._write(local_dir, name, blob)
            written += len(blob)
            if on_bytes:
                on_bytes(len(blob))
            if on_files:
                on_files(1, len(tree))
        return str(local_dir)

    def fetch_files(self, repo_id, revision, paths, local_dir,
                    on_bytes: Callable[[int], None] | None = None) -> None:
        tree = self._tree(revision)
        for name in paths:
            self._write(local_dir, name, tree[name])
            if on_bytes and tree[name]:
                on_bytes(len(tree[name]))

    def fetch_file(self, repo_id, filename, local_dir,
                   on_bytes: Callable[[int], None] | None = None) -> str:
        self._maybe_raise()
        if filename not in self.files:
            raise HFNotFound(f"no such file in repository: {filename}")
        blob = self.files[filename]
        p = self._write(local_dir, filename, blob)
        if on_bytes and blob:
            on_bytes(len(blob))
        return str(p)

    @staticmethod
    def _write(local_dir, name: str, blob: bytes) -> Path:
        p = Path(local_dir) / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(blob)
        return p

    def commit(self, repo_id, revision, adds, deletes, message,
               parent_commit: str | None = None, repo_type: str = "dataset",
               description: str = "") -> str:
        self._maybe_raise()
        if parent_commit is not None and parent_commit != self._sha:
            raise HFConflict("precondition failed")
        for p in deletes:
            if p not in self.files:
                raise HFNotFound(f"no such file in repository: {p}")
        self.commits.append({
            "repo_id": repo_id,
            "revision": revision,
            "adds": list(adds),
            "deletes": list(deletes),
            "message": message,
            "parent_commit": parent_commit,
            "repo_type": repo_type,
        })
        return self.push({**{rp: Path(lp).read_bytes() for rp, lp in adds},
                          **{p: None for p in deletes}}, f"{message}\n{description}")
