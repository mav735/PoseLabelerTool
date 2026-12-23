import pytest
from types import SimpleNamespace
from app.hf.download import ProgressSink, run_download
from app.hf.fake import FakeHFClient
from app.hf.client import HFAuthError, HFError, RemoteFile
from app.hf.sync import SyncRefused
from app.jobs import JobCanceled
from app.models import Job, PendingChange
from app.sync_state import read_sync, write_sync, is_complete


def _cfg(root, catalog_path):
    return SimpleNamespace(datasets_root=root, models_root=root / "models",
                           catalog_path=catalog_path)


def _catalog(path, name="rust", repo="a/b"):
    path.write_text(f"datasets:\n  - name: {name}\n    repo: {repo}\n    revision: main\nmodels: []\n")
    return path


class _FakeClock:
    def __init__(self): self.t = 0.0
    def __call__(self): return self.t
    def advance(self, dt): self.t += dt


def test_sink_throttles_writes(db_session):
    job = Job(dataset="ds", type="download", params={})
    db_session.add(job); db_session.commit()
    clock = _FakeClock()
    sink = ProgressSink(db_session, job, 1000, now=clock, min_interval=0.5)
    sink.add(100)                      # first add always lands
    assert job.processed == 100
    sink.add(100)                      # too soon: buffered, not written
    assert job.processed == 100
    clock.advance(1.0)
    sink.add(100)
    assert job.processed == 300        # buffered bytes included


def test_sink_records_total_rate_and_eta(db_session):
    job = Job(dataset="ds", type="download", params={})
    db_session.add(job); db_session.commit()
    clock = _FakeClock()
    sink = ProgressSink(db_session, job, 1000, now=clock, min_interval=0.0)
    sink.add(200)
    clock.advance(2.0)
    sink.add(200)
    assert job.total == 1000
    assert job.processed == 400
    assert job.meta["rate_bps"] > 0
    assert job.meta["eta_seconds"] is not None


def test_sink_records_file_counts(db_session):
    job = Job(dataset="ds", type="download", params={})
    db_session.add(job); db_session.commit()
    sink = ProgressSink(db_session, job, 1000, now=_FakeClock(), min_interval=0.0)
    sink.add_files(1, 4)
    sink.add_files(1, 4)
    assert job.meta["files_done"] == 2
    assert job.meta["files_total"] == 4


def test_sink_survives_concurrent_reporters(db_session):
    """snapshot_download reports from ~8 threads; none of them may be lost.

    Probabilistic, not a proof. Two things give it power, and BOTH are needed:
    tightening the GIL switch interval, and enough iterations. Measured on the
    28-core box this runs on: at 8x100 adds the unlocked code passed 25/25 runs
    — pure decoration. At 8x10000 it loses 35-37% of updates every time
    (~507k of 800k), so the test fails reliably against a missing lock.

    Restore the interval afterwards so it cannot leak into the rest of the suite.
    """
    import sys
    import threading

    job = Job(dataset="ds", type="download", params={})
    db_session.add(job); db_session.commit()
    # Default min_interval: the buffered path is the one under contention, and
    # this avoids 80,000 serialized Postgres commits.
    sink = ProgressSink(db_session, job, 800_000)

    def worker():
        for _ in range(10_000):
            sink.add(10)

    previous = sys.getswitchinterval()
    sys.setswitchinterval(1e-6)
    try:
        threads = [threading.Thread(target=worker) for _ in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
    finally:
        sys.setswitchinterval(previous)

    sink.flush()
    assert job.processed == 800_000


def test_human_bytes_reads_as_sizes():
    from app.hf.download import human_bytes
    assert human_bytes(512) == "512 B"
    assert human_bytes(2 * 1024 * 1024) == "2.0 MB"
    assert human_bytes(3 * 1024 ** 3) == "3.0 GB"


def test_running_out_of_space_names_both_numbers(db_session, tmp_path):
    from app.hf.client import HFDiskFull
    cat = _catalog(tmp_path / "datasets.yaml")
    job = Job(dataset="rust", type="download", params={})
    db_session.add(job); db_session.commit()

    def _partial_then_fail(repo_id, revision, local_dir, repo_type="dataset",
                           on_bytes=None, on_files=None):
        if on_bytes:
            on_bytes(512 * 1024 * 1024)      # 512 MB in, then the disk fills
        raise HFDiskFull("out of space")

    client = FakeHFClient()
    client.list_files = lambda *a: {"images/1.jpg": RemoteFile(1024 ** 3, "")}
    client.snapshot = _partial_then_fail
    with pytest.raises(HFDiskFull) as ei:
        run_download(db_session, _cfg(tmp_path, cat), job, client)
    assert "ran out of space at" in str(ei.value)
    assert "512.0 MB" in str(ei.value)       # how far it got
    assert "1.0 GB" in str(ei.value)         # what it needed


def test_out_of_space_counts_bytes_still_buffered(db_session, tmp_path):
    """The message must include bytes not yet flushed when the disk filled.

    The first `add` always writes, so a single-report fake cannot catch this.
    The second lands inside the throttle window, and only the flush in the
    `except` block gets it into job.processed before the message is built.

    Sizes are kept under 2**31-1: `Job.total` is a Postgres INTEGER column,
    and 2 GiB (2147483648) overflows it by exactly one byte — a real,
    unrelated bound this test must respect rather than trip.
    """
    from app.hf.client import HFDiskFull
    cat = _catalog(tmp_path / "datasets.yaml")
    job = Job(dataset="rust", type="download", params={})
    db_session.add(job); db_session.commit()

    half = 512 * 1024 * 1024

    def _two_reports_then_fail(repo_id, revision, local_dir, repo_type="dataset",
                               on_bytes=None, on_files=None):
        on_bytes(half)        # flushes: first call always writes
        on_bytes(half)        # buffered: inside the default 0.5s throttle window
        raise HFDiskFull("out of space")

    client = FakeHFClient()
    client.list_files = lambda *a: {"images/1.jpg": RemoteFile(3 * half, "")}   # 1.5 GB
    client.snapshot = _two_reports_then_fail
    with pytest.raises(HFDiskFull) as ei:
        run_download(db_session, _cfg(tmp_path, cat), job, client)
    assert "1.0 GB" in str(ei.value)       # both halves, not just the flushed one
    assert "1.5 GB" in str(ei.value)


def test_sink_eta_is_none_before_any_rate(db_session):
    job = Job(dataset="ds", type="download", params={})
    db_session.add(job); db_session.commit()
    sink = ProgressSink(db_session, job, 1000, now=_FakeClock(), min_interval=0.0)
    sink.add(10)
    assert job.meta["eta_seconds"] is None


def test_download_writes_files_and_marks_complete(db_session, tmp_path):
    cat = _catalog(tmp_path / "datasets.yaml")
    job = Job(dataset="rust", type="download", params={})
    db_session.add(job); db_session.commit()
    client = FakeHFClient(files={"images/000/1.jpg": b"xxxx", "labels/000/1.txt": b"y"},
                          sha="abc123")
    run_download(db_session, _cfg(tmp_path, cat), job, client)
    ds = tmp_path / "rust"
    assert (ds / "images" / "000" / "1.jpg").exists()
    assert read_sync(ds)["revision"] == "abc123"
    assert is_complete(ds) is True
    assert job.processed == job.total == 5


def test_download_uses_local_dir_not_the_shared_cache(db_session, tmp_path):
    cat = _catalog(tmp_path / "datasets.yaml")
    job = Job(dataset="rust", type="download", params={})
    db_session.add(job); db_session.commit()
    client = FakeHFClient(files={"a.txt": b"a"})
    run_download(db_session, _cfg(tmp_path, cat), job, client)
    repo_id, revision, local_dir, repo_type = client.snapshot_calls[0]
    assert local_dir == str(tmp_path / "rust")
    assert repo_type == "dataset"


def test_a_failed_download_leaves_the_dataset_not_ready(db_session, tmp_path):
    cat = _catalog(tmp_path / "datasets.yaml")
    job = Job(dataset="rust", type="download", params={})
    db_session.add(job); db_session.commit()
    client = FakeHFClient(files={"images/000/1.jpg": b"xx", "images/000/2.jpg": b"yy"},
                          fail_after_bytes=2)
    with pytest.raises(HFError):
        run_download(db_session, _cfg(tmp_path, cat), job, client)
    ds = tmp_path / "rust"
    assert is_complete(ds) is False     # marker says incomplete, so not selectable
    assert job.processed == 2           # bytes transferred are recorded


def test_a_download_larger_than_two_gigabytes_is_representable(db_session, tmp_path):
    """jobs.processed/total count BYTES since the HF transport landed.

    The acceptance repo is 2.62 GB, so a 32-bit column overflows on the very
    first progress write. Anything at or below ~2.0 GiB passes vacuously --
    this deliberately sits above it.
    """
    job = Job(dataset="big", type="download", params={})
    db_session.add(job); db_session.commit()
    huge = 3 * 1024 ** 3                      # 3 GiB, comfortably over 2^31-1
    sink = ProgressSink(db_session, job, huge)
    sink.add(huge)
    sink.flush()
    assert job.total == huge
    assert job.processed == huge


def test_download_refuses_a_catalog_entry_with_no_repo(db_session, tmp_path):
    cat = tmp_path / "datasets.yaml"
    cat.write_text("datasets:\n  - name: localonly\nmodels: []\n")
    job = Job(dataset="localonly", type="download", params={})
    db_session.add(job); db_session.commit()
    with pytest.raises(ValueError):
        run_download(db_session, _cfg(tmp_path, cat), job, FakeHFClient())


def test_an_unreachable_repo_leaves_no_directory_behind(db_session, tmp_path):
    """Otherwise `discover()` reports a never-downloaded dataset as local."""
    from app.hf.client import HFNotFound
    cat = _catalog(tmp_path / "datasets.yaml")
    job = Job(dataset="rust", type="download", params={})
    db_session.add(job); db_session.commit()
    client = FakeHFClient(raises=HFNotFound("repository or file not found"))
    with pytest.raises(HFNotFound):
        run_download(db_session, _cfg(tmp_path, cat), job, client)
    assert not (tmp_path / "rust").exists()


def test_auth_failure_message_never_contains_the_token(db_session, tmp_path):
    cat = _catalog(tmp_path / "datasets.yaml")
    job = Job(dataset="rust", type="download", params={})
    db_session.add(job); db_session.commit()
    client = FakeHFClient(raises=HFAuthError("not authorised for a/b"))
    with pytest.raises(HFAuthError) as ei:
        run_download(db_session, _cfg(tmp_path, cat), job, client)
    assert "hf_" not in str(ei.value)


def test_sink_can_start_from_an_initial_count(db_session):
    job = Job(dataset="ds", type="download", params={})
    db_session.add(job); db_session.commit()
    sink = ProgressSink(db_session, job, 1000, initial=400)
    assert job.processed == 400
    sink.add(100)
    sink.flush()
    assert job.processed == 500


def test_a_resumed_download_counts_bytes_already_on_disk(db_session, tmp_path):
    """The defect this fixes: a resume reported only the NEW bytes.

    Measured live: the bar read 12.9% when the dataset was 41.6% complete.
    """
    cat = _catalog(tmp_path / "datasets.yaml")
    ds = tmp_path / "rust"
    (ds / "images" / "000").mkdir(parents=True)
    (ds / "images" / "000" / "old.jpg").write_bytes(b"x" * 600)   # already there
    job = Job(dataset="rust", type="download", params={})
    db_session.add(job); db_session.commit()

    write_sync(ds, revision="fakesha", completed=False)
    client = FakeHFClient(files={"images/000/old.jpg": b"x" * 600,
                                 "images/000/new.jpg": b"y" * 400})
    whole = client.snapshot

    def resume(repo_id, revision, local_dir, on_bytes=None, on_files=None):
        assert job.processed == 600         # shown before the first new byte
        whole(repo_id, revision, local_dir)
        on_bytes(400)
    client.snapshot = resume
    run_download(db_session, _cfg(tmp_path, cat), job, client)
    # 600 already present + 400 newly fetched == the full 1000, i.e. 100%.
    assert job.processed == 1000
    assert job.total == 1000


def _job(db_session):
    job = Job(dataset="rust", type="download", params={})
    db_session.add(job); db_session.commit()
    return job


REPO = {"images/000/1.jpg": b"xxxx", "labels/000/1.txt": b"y"}


def test_a_download_is_pinned_to_the_resolved_commit(db_session, tmp_path):
    """Somebody pushes between "which commit?" and "give me the files"."""
    cat = _catalog(tmp_path / "datasets.yaml")
    client = FakeHFClient(files=REPO, sha="before")
    ask = client.repo_sha

    def ask_then_push(*args):
        sha = ask(*args)
        client.push({"labels/000/1.txt": b"newer"})
        return sha
    client.repo_sha = ask_then_push
    run_download(db_session, _cfg(tmp_path, cat), _job(db_session), client)
    assert read_sync(tmp_path / "rust")["revision"] == "before"
    assert (tmp_path / "rust" / "labels/000/1.txt").read_bytes() == b"y"


def test_missing_files_keep_the_dataset_incomplete(db_session, tmp_path):
    """The library can return without an error and without the files."""
    cat = _catalog(tmp_path / "datasets.yaml")
    client = FakeHFClient(files=REPO)
    whole = client.snapshot

    def without_labels(repo_id, revision, local_dir, **progress):
        whole(repo_id, revision, local_dir, **progress)
        (tmp_path / "rust/labels/000/1.txt").unlink()
    client.snapshot = without_labels
    with pytest.raises(HFError, match="1 of 2 files did not arrive.*labels/000/1.txt"):
        run_download(db_session, _cfg(tmp_path, cat), _job(db_session), client)
    assert is_complete(tmp_path / "rust") is False


def test_an_old_copy_of_the_same_size_is_fetched_again(db_session, tmp_path):
    """When the library cannot ask about a file it keeps the copy on disk. Label
    edits keep the file size, so only the content tells."""
    cat = _catalog(tmp_path / "datasets.yaml")
    ds = tmp_path / "rust"
    (ds / "labels/000").mkdir(parents=True)
    (ds / "labels/000/1.txt").write_bytes(b"o")
    write_sync(ds, revision="older", completed=False)
    client = FakeHFClient(files=REPO)
    write = client._write
    client._write = lambda d, name, blob: (
        None if (d / name).exists() else write(d, name, blob))
    run_download(db_session, _cfg(tmp_path, cat), _job(db_session), client)
    assert (ds / "labels/000/1.txt").read_bytes() == b"y"
    assert is_complete(ds) is True


def test_a_download_refuses_to_overwrite_unsynced_work(db_session, tmp_path):
    cat = _catalog(tmp_path / "datasets.yaml")
    ds = tmp_path / "rust"
    (ds / "labels/000").mkdir(parents=True)
    (ds / "labels/000/1.txt").write_text("mine")
    write_sync(ds, revision="fakesha", completed=False)
    db_session.add(PendingChange(dataset="rust", path="labels/000/1.txt", op="add"))
    with pytest.raises(SyncRefused, match="never sent"):
        run_download(db_session, _cfg(tmp_path, cat), _job(db_session), FakeHFClient(files=REPO))
    assert (ds / "labels/000/1.txt").read_text() == "mine"


@pytest.mark.parametrize("marker", [None, ""])
def test_a_download_refuses_files_of_unknown_origin(db_session, tmp_path, marker):
    """No marker: somebody's own folder. An empty one: a full disk ate it."""
    cat = _catalog(tmp_path / "datasets.yaml")
    ds = tmp_path / "rust"
    (ds / "labels/000").mkdir(parents=True)
    (ds / "labels/000/1.txt").write_text("mine")
    if marker is not None:
        (ds / ".plt-sync.json").write_text(marker)
    with pytest.raises(SyncRefused, match="Link it"):
        run_download(db_session, _cfg(tmp_path, cat), _job(db_session), FakeHFClient(files=REPO))
    assert (ds / "labels/000/1.txt").read_text() == "mine"


def test_a_download_stops_when_canceled(db_session, tmp_path):
    cat = _catalog(tmp_path / "datasets.yaml")
    job = _job(db_session)
    client = FakeHFClient(files=REPO)

    def canceled_meanwhile(repo_id, revision, local_dir, on_bytes, on_files):
        db_session.query(Job).update({"status": "canceled"})
        db_session.commit()
        try:
            on_bytes(4)
        except JobCanceled as e:
            raise HFError(str(e))               # as the real client reports it
    client.snapshot = canceled_meanwhile
    with pytest.raises(JobCanceled):
        run_download(db_session, _cfg(tmp_path, cat), job, client)
    assert is_complete(tmp_path / "rust") is False


def test_fetching_a_file_twice_cannot_push_progress_past_the_total(db_session, tmp_path):
    cat = _catalog(tmp_path / "datasets.yaml")
    job = _job(db_session)
    client = FakeHFClient(files=REPO)
    whole, calls = client.snapshot, []

    def first_time_broken(repo_id, revision, local_dir, **progress):
        whole(repo_id, revision, local_dir, **progress)
        calls.append(revision)
        if len(calls) == 1:
            (tmp_path / "rust/images/000/1.jpg").write_bytes(b"oops")
    client.snapshot = first_time_broken
    run_download(db_session, _cfg(tmp_path, cat), job, client)
    assert len(calls) == 2
    assert job.processed == job.total == 5


def test_a_resumed_download_drops_what_the_repo_has_deleted_since(db_session, tmp_path):
    cat = _catalog(tmp_path / "datasets.yaml")
    ds = tmp_path / "rust"
    client = FakeHFClient(files={**REPO, "images/000/2.jpg": b"bad frame"}, sha="s0")
    client.snapshot("a/b", "s0", ds)
    write_sync(ds, revision="s0", completed=False)
    (ds / "images/000/3.jpg").write_text("put here by hand")
    client.push({"images/000/2.jpg": None})
    run_download(db_session, _cfg(tmp_path, cat), _job(db_session), client)
    assert not (ds / "images/000/2.jpg").exists()
    assert (ds / "images/000/3.jpg").exists()
