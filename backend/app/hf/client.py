"""The only module that talks to HuggingFace.

Everything else takes a client object, so the rest of the system tests
offline against `fake.FakeHFClient`. Keeping the network behind one seam
is what makes that possible — do not import `huggingface_hub` elsewhere.
"""
import errno
import functools
import hashlib
import os
import re
import threading
from dataclasses import dataclass
from fnmatch import fnmatch
from itertools import islice
from typing import Callable

TOKEN_ENV = "PLT_HF_TOKEN"

# Files of this installation. Whoever uploaded a dataset folder by hand may have
# put theirs into the repo; they must never land on top of ours.
LOCAL_ONLY = (".plt-sync.json", ".trash/*", ".cache/*")

# Seconds without a single byte, after which a request fails. The library waits
# forever, and one stalled connection then holds the transfer lane until the
# backend is restarted. The hub takes its time to answer a large commit.
CONNECT_TIMEOUT = 15.0
READ_TIMEOUT = 120.0

# How far back to look for a commit of ours; see commit_after.
_HISTORY_LIMIT = 2000


class _NullWriter:
    """Swallows tqdm's rendering. Progress is reported through the job row."""
    def write(self, *args, **kwargs):
        pass

    def flush(self, *args, **kwargs):
        pass


_NULL_WRITER = _NullWriter()


class HFError(Exception):
    """Any failure talking to HuggingFace."""


class HFAuthError(HFError):
    """Not authorised for this repo — missing, invalid or unprivileged token."""


class HFNotFound(HFError):
    """The repo or revision does not exist."""


class HFDiskFull(HFError):
    """The filesystem ran out of space mid-transfer."""


class HFConflict(HFError):
    """The remote branch moved; our parent_commit no longer matches."""


def token_from_env() -> str | None:
    # A stray space or newline makes it an illegal header, and the error that
    # causes quotes the whole header.
    return (os.environ.get(TOKEN_ENV) or "").strip() or None


@dataclass(frozen=True)
class RemoteFile:
    """What the hub knows about one file, enough to compare it with a local one."""
    size: int
    blob_id: str                 # git's hash of the content; of a pointer if LFS
    sha256: str | None = None    # of the content, for LFS files only

    def matches(self, path) -> bool:
        try:
            if os.path.getsize(path) != self.size:
                return False
            with open(path, "rb") as f:
                if self.sha256 is not None:
                    return hashlib.file_digest(f, "sha256").hexdigest() == self.sha256
                return _git_blob_id(f.read()) == self.blob_id
        except OSError:
            return False


@dataclass(frozen=True)
class RemoteCommit:
    sha: str
    message: str


def _git_blob_id(data: bytes) -> str:
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def _is_local_only(path: str) -> bool:
    return any(fnmatch(path, pattern) for pattern in LOCAL_ONLY)


def _progress_class(on_bytes: Callable[[int], None] | None = None,
                    on_files: Callable[[int, int], None] | None = None):
    """A tqdm subclass that splits byte progress from file progress.

    `snapshot_download` builds two `unit="B"` bars from this class: one counting
    network bytes (deduplicated, so smaller than the files) and one counting
    bytes written to disk. Both call `update()`. They measure the same transfer,
    so the honest figure is the furthest-along bar — summing them double-counts,
    reporting close to twice the real size. Tracking each bar and emitting the
    delta of the maximum stays correct whether the library makes one bar or five.
    """
    from tqdm.auto import tqdm as _tqdm

    if on_bytes is None and on_files is None:
        return _tqdm

    seen: dict[int, int] = {}
    keep: list = []          # hold references so ids cannot be recycled
    emitted = 0
    lock = threading.Lock()

    class _ReportingTqdm(_tqdm):
        def __init__(self, *args, **kwargs):
            # Force the sink unconditionally, not via setdefault:
            # huggingface_hub passes its own `file` in some paths, and a bar
            # that renders "sometimes" is the worst outcome.
            kwargs["file"] = _NULL_WRITER
            super().__init__(*args, **kwargs)

        def update(self, n=1):
            nonlocal emitted
            if n:
                if getattr(self, "unit", None) == "B":
                    if on_bytes is not None:
                        # `snapshot_download` runs up to `max_workers` (8 by
                        # default) file downloads concurrently, and each one
                        # calls update() on these same bar instances from its
                        # own thread — so the accounting below needs a lock.
                        # The callback itself runs OUTSIDE the lock: it may
                        # commit to Postgres downstream, and holding the lock
                        # across that would serialize 8 threads behind the
                        # slowest write. Deltas are order-independent, so
                        # releasing before calling out is safe.
                        delta = 0
                        with lock:
                            key = id(self)
                            if key not in seen:
                                keep.append(self)
                            seen[key] = seen.get(key, 0) + int(n)
                            best = max(seen.values())
                            if best > emitted:
                                delta = best - emitted
                                emitted = best
                        if delta:
                            on_bytes(delta)
                elif on_files is not None:
                    on_files(int(n), int(getattr(self, "total", 0) or 0))
            return super().update(n)

    return _ReportingTqdm


_NOT_AUTHORISED = ("HuggingFace refused access to this repository. "
                   "Check HF_TOKEN; syncing needs a token with write access.")
_NOT_FOUND = ("HuggingFace has no such repository or file, or HF_TOKEN gives no access to it.")
_UNREACHABLE = "HuggingFace cannot be reached."


def _redact(text: str, token: str | None) -> str:
    if token:
        text = text.replace(token, "***")
    return re.sub(r"hf_\w+", "hf_***", text)


def _translate(exc: Exception, token: str | None = None) -> HFError:
    """An error whose text can be shown to the user, and never holds the token."""
    import httpx
    from huggingface_hub.utils import (EntryNotFoundError, GatedRepoError,
                                       HfHubHTTPError, LocalEntryNotFoundError,
                                       RepositoryNotFoundError)
    if isinstance(exc, OSError) and exc.errno == errno.ENOSPC:
        # Caught before the generic handler: run_download re-raises this with
        # the byte counts, which only it knows.
        return HFDiskFull("out of space")
    if isinstance(exc, LocalEntryNotFoundError):
        # "Not in the cache either": the reason is what went wrong before that.
        cause = exc.__cause__
        return _translate(cause, token) if isinstance(cause, Exception) else HFError(_UNREACHABLE)
    if isinstance(exc, httpx.TimeoutException):
        return HFError("HuggingFace did not answer in time.")
    if isinstance(exc, httpx.TransportError) and not isinstance(exc, httpx.LocalProtocolError):
        return HFError(_UNREACHABLE)
    if isinstance(exc, (GatedRepoError,)):
        return HFAuthError(_NOT_AUTHORISED)
    if isinstance(exc, (RepositoryNotFoundError, EntryNotFoundError)):
        return HFNotFound(_NOT_FOUND)
    if isinstance(exc, HfHubHTTPError):
        status = getattr(getattr(exc, "response", None), "status_code", None)
        if status in (401, 403):
            return HFAuthError(_NOT_AUTHORISED)
        if status == 404:
            return HFNotFound(_NOT_FOUND)
        if status == 412:
            return HFConflict("The repository has changed since the last sync.")
        reason = _redact(getattr(exc, "server_message", None) or "", token)[:200]
        return HFError(f"HuggingFace returned HTTP {status}" + (f": {reason}" if reason else "."))
    return HFError(_redact(str(exc), token)[:200])


def _no_endless_wait(request) -> None:
    """Give every request a time limit, also those that ask for none.

    The library passes timeout=None explicitly in many places, which a default
    on the client would not override.
    """
    limits = request.extensions.get("timeout") or {}
    request.extensions["timeout"] = {
        "connect": limits.get("connect") or CONNECT_TIMEOUT,
        "read": limits.get("read") or READ_TIMEOUT,
        "write": limits.get("write") or READ_TIMEOUT,
        "pool": limits.get("pool") or READ_TIMEOUT,
    }


@functools.cache
def _limit_library_waits() -> None:
    from huggingface_hub.utils import set_client_factory
    from huggingface_hub.utils._http import default_client_factory

    def factory():
        client = default_client_factory()
        hooks = client.event_hooks
        client.event_hooks = {**hooks, "request": [*hooks["request"], _no_endless_wait]}
        return client
    set_client_factory(factory)


class HFClient:
    def __init__(self, token: str | None = None):
        self._token = token

    @property
    def has_token(self) -> bool:
        return bool(self._token)

    def _api(self):
        from huggingface_hub import HfApi
        _limit_library_waits()
        return HfApi(token=self._token)

    def _error(self, exc: Exception) -> HFError:
        return _translate(exc, self._token)

    def file_size(self, repo_id: str, filename: str, repo_type: str = "model",
                  revision: str = "main") -> int:
        """The size of ONE file. A model repo may hold several checkpoints."""
        try:
            info = self._api().repo_info(repo_id, repo_type=repo_type,
                                         revision=revision, files_metadata=True)
        except Exception as e:                      # noqa: BLE001 - translated below
            raise self._error(e) from None
        for s in (info.siblings or []):
            if getattr(s, "rfilename", None) == filename:
                return int(getattr(s, "size", 0) or 0)
        raise HFNotFound(f"no such file in repository: {filename}")

    def repo_sha(self, repo_id: str, revision: str = "main",
                 repo_type: str = "dataset") -> str:
        try:
            info = self._api().repo_info(repo_id, repo_type=repo_type,
                                         revision=revision)
        except Exception as e:                      # noqa: BLE001
            raise self._error(e) from None
        return str(info.sha or "")

    def list_files(self, repo_id: str, revision: str) -> dict[str, RemoteFile]:
        """Every file of a dataset repo at one revision."""
        try:
            return _by_path(self._api().list_repo_tree(
                repo_id, repo_type="dataset", revision=revision, recursive=True))
        except Exception as e:                      # noqa: BLE001
            raise self._error(e) from None

    def file_info(self, repo_id: str, paths: list[str], revision: str) -> dict[str, RemoteFile]:
        """Like `list_files`, for a few paths. Those the repo lacks are left out."""
        try:
            return _by_path(self._api().get_paths_info(
                repo_id, paths, repo_type="dataset", revision=revision))
        except Exception as e:                      # noqa: BLE001
            raise self._error(e) from None

    def commit_after(self, repo_id: str, base: str, head: str) -> RemoteCommit | None:
        """The commit made right on top of `base`, looking back from `head`.

        None when `base` is not found there: somebody rewrote the history.
        """
        from huggingface_hub.utils import build_hf_headers, paginate
        url = f"{self._api().endpoint}/api/datasets/{repo_id}/commits/{head}"
        newer = None
        try:
            # Not list_repo_commits: it fetches the whole history first.
            for c in islice(paginate(url, params={}, headers=build_hf_headers(token=self._token)),
                            _HISTORY_LIMIT):
                if c["id"] == base:
                    return newer
                newer = RemoteCommit(c["id"], f"{c.get('title', '')}\n{c.get('message', '')}")
        except Exception as e:                      # noqa: BLE001
            raise self._error(e) from None
        return None

    def snapshot(self, repo_id: str, revision: str, local_dir,
                 repo_type: str = "dataset",
                 on_bytes: Callable[[int], None] | None = None,
                 on_files: Callable[[int, int], None] | None = None) -> str:
        """Fetch a whole repo. Pass a commit SHA as `revision`: for a branch name
        the library asks for its head again, and when that one request fails it
        returns the folder as it is, without an error."""
        from huggingface_hub import snapshot_download
        _limit_library_waits()
        try:
            return snapshot_download(
                repo_id=repo_id,
                repo_type=repo_type,
                revision=revision,
                # local_dir is REQUIRED: the default cache symlinks into a
                # shared store, and this app edits label files in place.
                local_dir=str(local_dir),
                ignore_patterns=list(LOCAL_ONLY),
                token=self._token,
                tqdm_class=_progress_class(on_bytes, on_files),
            )
        except Exception as e:                      # noqa: BLE001
            raise self._error(e) from None

    def fetch_files(self, repo_id: str, revision: str, paths, local_dir,
                    on_bytes: Callable[[int], None] | None = None) -> None:
        """Fetch some files of a dataset repo into `local_dir`."""
        from concurrent.futures import ThreadPoolExecutor
        from huggingface_hub import hf_hub_download
        _limit_library_waits()

        def fetch(path):
            hf_hub_download(
                repo_id=repo_id, filename=path, repo_type="dataset", revision=revision,
                local_dir=str(local_dir), token=self._token,
                # A class per file: it reports the furthest of its bars.
                tqdm_class=_progress_class(on_bytes))

        pool = ThreadPoolExecutor(max_workers=8)
        try:
            for _ in pool.map(fetch, paths):
                pass
        except Exception as e:                      # noqa: BLE001
            raise self._error(e) from None
        finally:
            pool.shutdown(cancel_futures=True)

    def fetch_file(self, repo_id: str, filename: str, local_dir,
                   on_bytes: Callable[[int], None] | None = None) -> str:
        from huggingface_hub import hf_hub_download
        _limit_library_waits()
        try:
            return hf_hub_download(
                repo_id=repo_id,
                filename=filename,
                repo_type="model",
                local_dir=str(local_dir),
                token=self._token,
                tqdm_class=_progress_class(on_bytes),
            )
        except Exception as e:                      # noqa: BLE001
            raise self._error(e) from None

    def commit(self, repo_id: str, revision: str, adds, deletes, message: str,
               parent_commit: str | None = None, repo_type: str = "dataset",
               description: str = "") -> str:
        """Commit adds and deletes as one atomic change; returns the new head.

        `adds` is (repo_path, local_path) pairs; `deletes` is repo paths. The
        CommitOperation objects are built here and never escape this module —
        that containment is what keeps every other module testable offline.
        """
        from huggingface_hub import CommitOperationAdd, CommitOperationDelete
        try:
            uploads = [CommitOperationAdd(path_in_repo=rp, path_or_fileobj=lp)
                       for rp, lp in adds]
            info = self._api().create_commit(
                repo_id=repo_id, repo_type=repo_type, revision=revision,
                operations=uploads + [CommitOperationDelete(path_in_repo=p) for p in deletes],
                commit_message=message, commit_description=description,
                parent_commit=parent_commit,
            )
        except Exception as e:                      # noqa: BLE001
            raise self._error(e) from None
        if uploads and not getattr(uploads[0], "_is_committed", True):
            # The hub had all of it already, so nothing was sent, and the library
            # answers with the current head. That may be somebody else's commit.
            return parent_commit or ""
        return str(getattr(info, "oid", "") or "")


def _by_path(entries) -> dict[str, RemoteFile]:
    from huggingface_hub.hf_api import RepoFile
    return {f.path: RemoteFile(f.size, f.blob_id, f.lfs.sha256 if f.lfs else None)
            for f in entries if isinstance(f, RepoFile) and not _is_local_only(f.path)}


def make_client() -> HFClient:
    return HFClient(token_from_env())
