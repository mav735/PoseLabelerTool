import pytest
from types import SimpleNamespace
from app.hf import sync as sync_mod
from app.hf.sync import SyncRefused, run_sync
from app.hf.fake import FakeHFClient
from app.hf.client import HFConflict, HFError
from app.jobs import JobCanceled
from app.models import Job, PendingChange
from app.sync_state import write_sync, is_diverged, mark_diverged, read_sync

LABEL = "labels/003/1.txt"
IMAGE = "images/003/1.jpg"


def _cfg(root, cat):
    return SimpleNamespace(datasets_root=root, models_root=root / "m",
                           catalog_path=cat, sync_enabled=True)


def _setup(tmp_path, db_session, *, paths=((LABEL, "add"),), revision="main"):
    """A synced dataset with one image whose label was then edited to "content"."""
    cat = tmp_path / "datasets.yaml"
    cat.write_text(f"datasets:\n  - name: ds\n    repo: a/b\n    revision: {revision}\nmodels: []\n")
    d = tmp_path / "ds"
    for path, text in ((IMAGE, "image"), (LABEL, "content")):
        (d / path).parent.mkdir(parents=True)
        (d / path).write_text(text)
    write_sync(d, revision="parentsha", completed=True)
    _pend(db_session, *paths)
    return cat, d, _job(db_session)


def _pend(db_session, *paths):
    for p, op in paths:
        db_session.add(PendingChange(dataset="ds", path=p, op=op))
    db_session.commit()


def _job(db_session):
    job = Job(dataset="ds", type="sync", params={})
    db_session.add(job); db_session.commit()
    return job


def _hub(**kwargs):
    return FakeHFClient(files={IMAGE: b"image", LABEL: b"before"}, sha="parentsha", **kwargs)


def _pending(db_session):
    return db_session.query(PendingChange).count()


def test_sync_commits_adds_and_clears_the_rows(db_session, tmp_path):
    cat, d, job = _setup(tmp_path, db_session)
    client = _hub()
    run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert client.commits[0]["adds"][0][0] == LABEL
    assert client.commits[0]["parent_commit"] == "parentsha"
    assert client.files[LABEL] == b"content"
    assert _pending(db_session) == 0
    assert job.message == "1 updated, 0 removed in the repository."


def test_sync_advances_the_marker_to_the_new_sha(db_session, tmp_path):
    cat, d, job = _setup(tmp_path, db_session)
    client = _hub()
    run_sync(db_session, _cfg(tmp_path, cat), job, client)
    written = read_sync(d)["revision"]
    assert written == job.result["revision"] == client.repo_sha("a/b")
    assert written != "parentsha"               # and genuinely moved off the parent


def test_sync_coalesces_repeated_edits(db_session, tmp_path):
    cat, d, job = _setup(tmp_path, db_session, paths=((LABEL, "add"),) * 3)
    client = _hub()
    run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert len(client.commits[0]["adds"]) == 1


def test_a_push_by_somebody_else_marks_diverged_and_keeps_the_rows(db_session, tmp_path):
    """Losing unpushed work to a conflict would be the worst outcome here."""
    cat, d, job = _setup(tmp_path, db_session)
    client = _hub()
    client.push({LABEL: b"theirs"})
    with pytest.raises(HFConflict, match="Resolve the dataset"):
        run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert is_diverged(d) is True
    assert read_sync(d)["revision"] == "parentsha"
    assert _pending(db_session) == 1
    assert client.files[LABEL] == b"theirs"


def test_a_push_during_the_commit_marks_diverged_too(db_session, tmp_path):
    cat, d, job = _setup(tmp_path, db_session)
    client = _hub()
    commit = client.commit

    def beaten(*args, **kwargs):
        client.push({LABEL: b"theirs"})
        return commit(*args, **kwargs)
    client.commit = beaten
    with pytest.raises(HFConflict):
        run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert is_diverged(d) is True
    assert client.files[LABEL] == b"theirs"


def test_changes_the_hub_already_has_do_not_move_the_marker(db_session, tmp_path):
    """Nothing to send, but the hub moved on. Recording its head would claim a
    commit that is not on this disk, and the next edit would undo it."""
    cat, d, job = _setup(tmp_path, db_session)
    (d / LABEL).write_text("before")
    client = _hub()
    client.push({"labels/003/2.txt": b"a fix by somebody else"})
    with pytest.raises(HFConflict):
        run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert read_sync(d)["revision"] == "parentsha"
    assert is_diverged(d) is True


def test_changes_the_hub_already_has_are_just_cleared(db_session, tmp_path):
    cat, d, job = _setup(tmp_path, db_session)
    (d / LABEL).write_text("before")
    client = _hub()
    run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert client.commits == []
    assert read_sync(d)["revision"] == "parentsha"
    assert _pending(db_session) == 0


def _lose_the_answer(client):
    commit = client.commit

    def lost(*args, **kwargs):
        commit(*args, **kwargs)
        client.commit = commit
        raise HFError("HuggingFace did not answer in time.")
    client.commit = lost


def test_our_own_commit_is_recognised_when_its_answer_was_lost(db_session, tmp_path):
    cat, d, job = _setup(tmp_path, db_session)
    client = _hub()
    _lose_the_answer(client)
    with pytest.raises(HFError):
        run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert _pending(db_session) == 1

    (d / LABEL).write_text("edited since")
    run_sync(db_session, _cfg(tmp_path, cat), _job(db_session), client)
    assert is_diverged(d) is False
    assert client.files[LABEL] == b"edited since"
    assert read_sync(d)["revision"] == client.repo_sha("a/b")
    assert _pending(db_session) == 0


def test_a_push_on_top_of_our_lost_commit_is_still_divergence(db_session, tmp_path):
    cat, d, job = _setup(tmp_path, db_session)
    client = _hub()
    _lose_the_answer(client)
    with pytest.raises(HFError):
        run_sync(db_session, _cfg(tmp_path, cat), job, client)
    ours = client.repo_sha("a/b")
    client.push({"labels/003/2.txt": b"theirs"})
    with pytest.raises(HFConflict):
        run_sync(db_session, _cfg(tmp_path, cat), _job(db_session), client)
    assert is_diverged(d) is True
    assert read_sync(d)["revision"] == ours      # ours is on this disk, theirs is not


def test_a_commit_of_another_installation_is_not_ours(db_session, tmp_path):
    """Same tool, same parent, same title. Only the id tells them apart."""
    cat, d, job = _setup(tmp_path, db_session)
    client = _hub()
    client.commit = lambda *a, **k: (_ for _ in ()).throw(HFError("network went away"))
    with pytest.raises(HFError):
        run_sync(db_session, _cfg(tmp_path, cat), job, client)
    client.push({LABEL: b"theirs"}, "labels: 1 updated, 0 removed\nplt-sync 0123456789abcdef")
    with pytest.raises(HFConflict):
        run_sync(db_session, _cfg(tmp_path, cat), _job(db_session), client)
    assert is_diverged(d) is True


def test_a_kill_between_the_marker_and_the_rows_replays_harmlessly(db_session, tmp_path):
    cat, d, job = _setup(tmp_path, db_session, paths=((LABEL, "delete"), (IMAGE, "delete")))
    (d / LABEL).unlink(); (d / IMAGE).unlink()
    client = _hub()
    run_sync(db_session, _cfg(tmp_path, cat), job, client)
    _pend(db_session, (LABEL, "delete"), (IMAGE, "delete"))        # as if never cleared
    run_sync(db_session, _cfg(tmp_path, cat), _job(db_session), client)
    assert len(client.commits) == 1
    assert _pending(db_session) == 0


@pytest.mark.parametrize("marker", [None, "{not json"])
def test_sync_refuses_without_a_known_revision(db_session, tmp_path, marker):
    """No `.plt-sync.json`, or one that cannot be read: no known parent.

    create_commit(parent_commit=None) performs no precondition check, so
    guessing here would write blind to the live branch.
    """
    cat, d, job = _setup(tmp_path, db_session)
    (d / ".plt-sync.json").unlink()
    if marker is not None:
        (d / ".plt-sync.json").write_text(marker)
    client = _hub()
    with pytest.raises(SyncRefused, match="Link it"):
        run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert client.commits == []
    assert _pending(db_session) == 1


def test_sync_refuses_a_diverged_dataset(db_session, tmp_path):
    cat, d, job = _setup(tmp_path, db_session)
    mark_diverged(d)
    client = _hub()
    with pytest.raises(SyncRefused, match="Resolve"):
        run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert client.commits == []
    assert _pending(db_session) == 1


def test_sync_refuses_an_unfinished_download(db_session, tmp_path):
    """A sync used to end by marking the dataset complete."""
    cat, d, job = _setup(tmp_path, db_session)
    write_sync(d, revision="parentsha", completed=False)
    with pytest.raises(SyncRefused, match="did not finish"):
        run_sync(db_session, _cfg(tmp_path, cat), job, _hub())
    assert read_sync(d)["completed"] is False


def test_a_failed_commit_keeps_the_rows(db_session, tmp_path):
    """Rows are deleted only after success, so a crash replays."""
    cat, d, job = _setup(tmp_path, db_session)
    with pytest.raises(HFError):
        run_sync(db_session, _cfg(tmp_path, cat), job, _hub(raises=HFError("network went away")))
    assert _pending(db_session) == 1


def test_nothing_pending_is_a_no_op(db_session, tmp_path):
    cat, d, job = _setup(tmp_path, db_session, paths=())
    client = _hub()
    run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert client.commits == []
    assert job.message == "Nothing to sync."


def test_an_add_whose_file_vanished_is_skipped(db_session, tmp_path):
    """The file was deleted after the row was written; committing a missing
    local file would fail the whole commit for one stale row."""
    cat, d, job = _setup(tmp_path, db_session, paths=(("labels/003/gone.txt", "add"),))
    client = _hub()
    run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert client.commits == []
    assert _pending(db_session) == 0


def test_sync_disabled_kill_switch_stops_a_queued_job(db_session, tmp_path):
    """Jobs are durable rows: sync_enabled: false plus a restart must not let
    an already-queued job get picked up and committed anyway."""
    cat, d, job = _setup(tmp_path, db_session)
    cfg = _cfg(tmp_path, cat)
    cfg.sync_enabled = False
    client = _hub()
    with pytest.raises(SyncRefused, match="turned off"):
        run_sync(db_session, cfg, job, client)
    assert client.commits == []
    assert _pending(db_session) == 1


def test_a_pinned_commit_sha_refuses_rather_than_attempting(db_session, tmp_path):
    """You cannot commit onto a commit SHA, only a branch."""
    cat, d, job = _setup(tmp_path, db_session, revision="a" * 40)
    client = _hub()
    with pytest.raises(SyncRefused, match="pinned to a commit"):
        run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert client.commits == []
    assert _pending(db_session) == 1


def test_deletes_are_committed(db_session, tmp_path):
    cat, d, job = _setup(tmp_path, db_session, paths=((IMAGE, "delete"), (LABEL, "delete")))
    (d / IMAGE).unlink(); (d / LABEL).unlink()
    client = _hub()
    run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert client.commits[0]["deletes"] == [IMAGE, LABEL]


def test_a_delete_the_hub_does_not_have_is_dropped_and_the_rest_goes_out(db_session, tmp_path):
    """It fails the whole commit on the hub, and used to do so every minute:
    nothing of this dataset was ever synced again."""
    cat, d, job = _setup(tmp_path, db_session,
                         paths=(("images/003/9.jpg", "delete"), (LABEL, "add")))
    client = _hub()
    run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert client.files[LABEL] == b"content"
    assert client.commits[0]["deletes"] == []
    assert _pending(db_session) == 0


def test_a_delete_whose_file_is_still_here_is_not_sent(db_session, tmp_path):
    cat, d, job = _setup(tmp_path, db_session, paths=((IMAGE, "delete"),))
    client = _hub()
    run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert IMAGE in client.files


def test_half_a_recorded_drop_removes_both_files(db_session, tmp_path):
    """The database failed between the image and the label. An image left on the
    hub without its label trains as background."""
    cat, d, job = _setup(tmp_path, db_session, paths=((LABEL, "delete"),))
    (d / IMAGE).unlink(); (d / LABEL).unlink()
    client = _hub()
    run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert client.files == {}


def test_a_large_sync_goes_out_in_parts(db_session, tmp_path, monkeypatch):
    monkeypatch.setattr(sync_mod, "CHUNK", 2)
    names = [f"labels/003/{i}.txt" for i in range(10, 15)]
    cat, d, job = _setup(tmp_path, db_session, paths=[(n, "add") for n in names])
    for n in names:
        (d / n).write_text(n)
    client = _hub()
    run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert [len(c["adds"]) for c in client.commits] == [2, 2, 1]
    assert all(client.files[n] == n.encode() for n in names)
    assert (job.processed, job.total) == (5, 5)
    assert read_sync(d)["revision"] == client.repo_sha("a/b")


def test_between_the_parts_no_image_is_without_its_label(db_session, tmp_path, monkeypatch):
    monkeypatch.setattr(sync_mod, "CHUNK", 1)
    new = ("images/003/5.jpg", "labels/003/5.txt")
    cat, d, job = _setup(tmp_path, db_session, paths=(
        (IMAGE, "delete"), (LABEL, "delete"), (new[0], "add"), (new[1], "add")))
    (d / IMAGE).unlink(); (d / LABEL).unlink()
    for n in new:
        (d / n).write_text("new")
    client = _hub()
    run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert len(client.commits) == 4
    for tree in client._trees.values():
        images = {p[7:-4] for p in tree if p.startswith("images/")}
        assert images <= {p[7:-4] for p in tree if p.startswith("labels/")}


def test_an_edit_during_the_commit_stays_pending(db_session, tmp_path):
    cat, d, job = _setup(tmp_path, db_session)
    client = _hub()
    commit = client.commit

    def edited_meanwhile(*args, **kwargs):
        sha = commit(*args, **kwargs)
        (d / LABEL).write_text("later")
        _pend(db_session, (LABEL, "add"))
        return sha
    client.commit = edited_meanwhile
    run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert _pending(db_session) == 1


def test_a_sync_stops_when_canceled(db_session, tmp_path):
    cat, d, job = _setup(tmp_path, db_session)
    job.status = "canceled"
    db_session.commit()
    client = _hub()
    with pytest.raises(JobCanceled):
        run_sync(db_session, _cfg(tmp_path, cat), job, client)
    assert client.commits == []
    assert _pending(db_session) == 1
