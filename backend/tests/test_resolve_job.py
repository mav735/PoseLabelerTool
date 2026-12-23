import pytest
from types import SimpleNamespace

from app import fswriter
from app.db import make_session_factory
from app.hf import changes, resolve
from app.hf.client import HFError
from app.hf.fake import FakeHFClient
from app.hf.resolve import run_resolve
from app.hf.sync import SyncRefused, run_sync
from app.jobs import JobCanceled
from app.models import Image, Job
from app.sync_state import is_complete, is_diverged, mark_diverged, read_sync, write_sync


def _tree(*numbers, text="v1"):
    out = {}
    for n in numbers:
        out[f"images/000/{n}.jpg"] = f"image {n}".encode()
        out[f"labels/000/{n}.txt"] = f"{text} {n}".encode()
    return out


@pytest.fixture()
def lab(tmp_path, db_session):
    """A dataset downloaded at "base", and the hub it came from."""
    cat = tmp_path / "datasets.yaml"
    cat.write_text("datasets:\n- name: ds\n  repo: a/b\nmodels: []\n")
    hub = FakeHFClient(files={**_tree(1, 2, 3, 4), "README.md": b"about"}, sha="base")
    d = tmp_path / "ds"
    hub.snapshot("a/b", "base", d)
    write_sync(d, revision="base", completed=True)
    sessions = make_session_factory(db_session.get_bind())
    fswriter.set_change_sink(
        lambda dd, path, op: changes.record(sessions, cat, dd, path, op))
    cfg = SimpleNamespace(datasets_root=tmp_path, models_root=tmp_path / "m",
                          catalog_path=cat, sync_enabled=True)

    def job(kind):
        j = Job(dataset="ds", type=kind, params={})
        db_session.add(j); db_session.commit()
        return j

    def run(client=hub):
        j = job("resolve")
        run_resolve(db_session, cfg, j, client)
        return j.result

    def sync():
        j = job("sync")
        run_sync(db_session, cfg, j, hub)
        return j.result

    yield SimpleNamespace(
        hub=hub, d=d, db=db_session, run=run, sync=sync, job=job, cfg=cfg,
        pending=lambda: changes.coalesce(changes.pending_rows(db_session, "ds")),
        disk=lambda: {p.relative_to(d).as_posix(): p.read_bytes() for p in d.rglob("*")
                      if p.is_file() and not p.relative_to(d).as_posix().startswith(".")})
    fswriter.set_change_sink(None)


def _diverge(lab, push):
    head = lab.hub.push(push)
    mark_diverged(lab.d)
    return head


def test_it_fetches_what_changed_on_the_hub(lab):
    head = _diverge(lab, {"labels/000/1.txt": b"fixed", "README.md": b"news",
                          "images/000/2.jpg": None, "labels/000/2.txt": None, **_tree(9)})
    result = lab.run()
    assert lab.disk() == lab.hub.files
    assert (result["fetched"], result["removed"], result["queued"]) == (4, 2, 0)
    assert result["conflicts"] == []
    assert read_sync(lab.d) == {"revision": head, "completed": True, "diverged": False}
    assert not (lab.d / ".cache" / "plt-incoming").exists()


def test_it_keeps_local_work_and_the_next_sync_sends_it(lab):
    fswriter.write_label(lab.d, "000", "3", "mine")
    fswriter.move_to_trash(lab.d, "000", "4")
    _diverge(lab, {"labels/000/1.txt": b"fixed"})
    result = lab.run()
    assert result["conflicts"] == []
    assert (lab.d / "labels/000/1.txt").read_text() == "fixed"
    assert (lab.d / "labels/000/3.txt").read_text() == "mine"
    lab.sync()
    assert lab.hub.files == lab.disk()
    assert lab.hub.files["labels/000/1.txt"] == b"fixed"
    assert "images/000/4.jpg" not in lab.hub.files


def test_changed_on_both_sides_stays_as_it_is_here_and_is_named(lab):
    fswriter.write_label(lab.d, "000", "1", "mine")
    fswriter.move_to_trash(lab.d, "000", "2")
    fswriter.write_label(lab.d, "000", "3", "mine")
    _diverge(lab, {"labels/000/1.txt": b"theirs", "labels/000/2.txt": b"theirs",
                   "images/000/3.jpg": None, "labels/000/3.txt": None})
    result = lab.run()
    assert (lab.d / "labels/000/1.txt").read_text() == "mine"
    assert result["conflicts"] == ["images/000/3.jpg", "labels/000/1.txt",
                                   "labels/000/2.txt", "labels/000/3.txt"]
    assert result["conflict_count"] == 4
    lab.sync()
    assert lab.hub.files == lab.disk()
    assert lab.hub.files["labels/000/1.txt"] == b"mine"
    # Their deletion of an image that was worked on here is taken back whole.
    assert lab.hub.files["images/000/3.jpg"] == b"image 3"


def test_both_sides_doing_the_same_is_no_conflict(lab):
    fswriter.write_label(lab.d, "000", "1", "same")
    fswriter.move_to_trash(lab.d, "000", "2")
    _diverge(lab, {"labels/000/1.txt": b"same", "images/000/2.jpg": None,
                   "labels/000/2.txt": None})
    assert lab.run()["conflicts"] == []


def test_an_edit_that_was_never_recorded_is_found(lab):
    """What an unreadable catalog or a database failure used to lose."""
    (lab.d / "labels/000/1.txt").write_text("lost edit")
    _diverge(lab, {"labels/000/2.txt": b"fixed"})
    assert lab.run()["queued"] == 1
    assert lab.pending() == {"labels/000/1.txt": "add"}
    lab.sync()
    assert lab.hub.files["labels/000/1.txt"] == b"lost edit"


def test_linking_fetches_the_missing_and_queues_the_different(lab):
    (lab.d / ".plt-sync.json").unlink()
    (lab.d / "labels/000/1.txt").write_text("mine")
    (lab.d / "images/000/2.jpg").unlink()
    (lab.d / "labels/000/2.txt").unlink()
    (lab.d / "images/000/7.jpg").write_text("only here")
    (lab.d / "labels/000.cache").write_text("a trainer's leftovers")
    result = lab.run()
    assert (result["fetched"], result["queued"]) == (2, 2)
    assert result["conflicts"] == ["labels/000/1.txt"]
    assert (lab.d / "labels/000/1.txt").read_text() == "mine"
    assert (lab.d / "images/000/2.jpg").read_bytes() == b"image 2"
    assert lab.pending() == {"labels/000/1.txt": "add", "images/000/7.jpg": "add"}
    assert read_sync(lab.d)["revision"] == "base"
    lab.sync()
    assert lab.hub.files["labels/000/1.txt"] == b"mine"
    assert "labels/000.cache" not in lab.hub.files


def test_linking_honours_images_dropped_before_there_was_a_repo(lab):
    (lab.d / ".plt-sync.json").unlink()
    fswriter.set_change_sink(None)
    fswriter.move_to_trash(lab.d, "000", "2")
    result = lab.run()
    assert result["fetched"] == 0
    assert not (lab.d / "images/000/2.jpg").exists()
    assert lab.pending() == {"images/000/2.jpg": "delete", "labels/000/2.txt": "delete"}


def test_an_emptied_marker_is_repaired(lab):
    (lab.d / ".plt-sync.json").write_text("")
    fswriter.write_label(lab.d, "000", "1", "mine")
    lab.run()
    assert is_complete(lab.d) is True
    assert (lab.d / "labels/000/1.txt").read_text() == "mine"
    assert lab.pending() == {"labels/000/1.txt": "add"}


def test_a_base_that_is_gone_from_the_hub_costs_no_local_work(lab):
    """Squashed history: nobody can tell who changed what, so all of it stays."""
    fswriter.write_label(lab.d, "000", "1", "mine")
    head = _diverge(lab, {"labels/000/2.txt": b"theirs"})
    del lab.hub._trees["base"]
    result = lab.run()
    assert result["conflicts"] == ["labels/000/1.txt", "labels/000/2.txt"]
    assert (lab.d / "labels/000/2.txt").read_text() == "v1 2"
    assert read_sync(lab.d)["revision"] == head


def test_a_push_while_it_runs_leaves_the_dataset_diverged_for_the_next_sync(lab):
    head = _diverge(lab, {"labels/000/1.txt": b"fixed"})
    fetch = lab.hub.fetch_files

    def push_too(*args, **kwargs):
        fetch(*args, **kwargs)
        lab.hub.push({"labels/000/2.txt": b"later"})
    lab.hub.fetch_files = push_too
    lab.run()
    assert read_sync(lab.d)["revision"] == head
    assert (lab.d / "labels/000/2.txt").read_text() == "v1 2"
    fswriter.write_label(lab.d, "000", "3", "mine")
    with pytest.raises(HFError):
        lab.sync()
    assert is_diverged(lab.d) is True


def test_work_done_while_it_runs_is_kept(lab):
    _diverge(lab, {"labels/000/1.txt": b"theirs", "images/000/2.jpg": None,
                   "labels/000/2.txt": None, "images/000/3.jpg": b"new image 3",
                   "labels/000/4.txt": b"theirs"})
    fetch = lab.hub.fetch_files

    def people_work(*args, **kwargs):
        fetch(*args, **kwargs)
        fswriter.write_label(lab.d, "000", "1", "mine")
        fswriter.write_label(lab.d, "000", "2", "mine")
        fswriter.move_to_trash(lab.d, "000", "3")
    lab.hub.fetch_files = people_work
    result = lab.run()
    disk = lab.disk()
    assert disk["labels/000/1.txt"] == b"mine"
    assert disk["labels/000/2.txt"] == b"mine"
    assert disk["images/000/2.jpg"] == b"image 2"
    assert "images/000/3.jpg" not in disk
    assert disk["labels/000/4.txt"] == b"theirs"
    assert result["conflicts"] == ["images/000/2.jpg", "images/000/3.jpg",
                                   "labels/000/1.txt", "labels/000/2.txt"]
    lab.sync()
    assert lab.hub.files == lab.disk()


def test_labels_arrive_before_their_images(lab, monkeypatch):
    """An image on screen without its label gets saved as unlabeled."""
    order = []
    real = resolve.replace_file
    monkeypatch.setattr(resolve, "replace_file",
                        lambda src, dst: (order.append(dst.parent.parent.name), real(src, dst)))
    _diverge(lab, _tree(7, 8, 9))
    lab.run()
    assert order == ["labels"] * 3 + ["images"] * 3


def test_a_scanned_dataset_shows_the_new_images(lab):
    from app.dataset import scan
    scan(lab.db, "ds", lab.d)
    _diverge(lab, {**_tree(9), "images/000/1.jpg": None, "labels/000/1.txt": None})
    lab.run()
    rows = {r.stem: r.deleted for r in lab.db.query(Image).filter(Image.dataset == "ds")}
    assert rows == {"1": True, "2": False, "3": False, "4": False, "9": False}


def test_a_dataset_in_step_is_refused(lab):
    with pytest.raises(SyncRefused, match="nothing to resolve"):
        lab.run()


def test_an_unfinished_download_is_refused_unless_it_holds_work(lab):
    write_sync(lab.d, revision="base", completed=False)
    with pytest.raises(SyncRefused, match="Start the download again"):
        lab.run()
    fswriter.write_label(lab.d, "000", "1", "mine")
    (lab.d / "labels/000/2.txt").unlink()               # never arrived
    lab.run()
    assert is_complete(lab.d) is True
    assert (lab.d / "labels/000/1.txt").read_text() == "mine"
    assert (lab.d / "labels/000/2.txt").read_text() == "v1 2"


def test_it_stops_when_canceled_and_can_be_started_again(lab):
    _diverge(lab, {"labels/000/1.txt": b"fixed"})
    fetch = lab.hub.fetch_files

    def cancel(*args, **kwargs):
        fetch(*args, **kwargs)
        lab.db.query(Job).update({"status": "canceled"})
        lab.db.commit()
    lab.hub.fetch_files = cancel
    with pytest.raises(JobCanceled):
        lab.run()
    assert (lab.d / "labels/000/1.txt").read_text() == "v1 1"
    assert is_diverged(lab.d) is True
    lab.hub.fetch_files = fetch
    lab.run()
    assert (lab.d / "labels/000/1.txt").read_text() == "fixed"


class _Killed(BaseException):
    """The process dies: no except clause of the job sees it."""


STEPS = ("stop_if_canceled", "replace_file", "write_sync", "update_sync", "_rescan", "flush_disks")


@pytest.mark.parametrize("linked", [True, False], ids=["diverged", "unlinked"])
@pytest.mark.parametrize("hub_moves_on", [False, True])
def test_it_can_die_at_any_step_and_be_started_again(lab, monkeypatch, linked, hub_moves_on):
    """Kill the job before its 1st, 2nd, 3rd... step, each time on top of what the
    previous run left behind, until one gets through. Whatever happened on the way,
    no local work may be lost and none of theirs undone."""
    fswriter.write_label(lab.d, "000", "1", "mine")
    (lab.d / "labels/000/2.txt").write_text("mine, unrecorded")
    if linked:
        _diverge(lab, {"labels/000/3.txt": b"theirs", "labels/000/4.txt": b"theirs", **_tree(8, 9)})
    else:
        (lab.d / ".plt-sync.json").unlink()
        lab.hub.push(_tree(8, 9))
        for path in ("labels/000/3.txt", "images/000/3.jpg"):
            (lab.d / path).unlink()

    monkeypatch.setattr(resolve, "CHUNK", 2)
    budget = {"left": 0}

    def mortal(name):
        real = getattr(resolve, name)

        def step(*args, **kwargs):
            if budget["left"] == 0:
                raise _Killed(name)
            budget["left"] -= 1
            return real(*args, **kwargs)
        return step
    for name in STEPS:
        monkeypatch.setattr(resolve, name, mortal(name))

    survived = 0
    for steps in range(200):
        budget["left"] = steps
        try:
            lab.run()
            break
        except _Killed:
            survived += 1
            lab.db.rollback()
            if hub_moves_on:
                lab.hub.push({"labels/000/8.txt": f"push {steps}".encode()})
    assert survived >= 5

    disk = lab.disk()
    assert disk["labels/000/1.txt"] == b"mine"
    assert disk["labels/000/2.txt"] == b"mine, unrecorded"
    before = dict(lab.hub.files)
    assert disk["labels/000/8.txt"] == before["labels/000/8.txt"]
    assert read_sync(lab.d) == {"revision": lab.hub.repo_sha("a/b"), "completed": True,
                                "diverged": False}
    lab.sync()
    assert lab.hub.files == lab.disk()
    changed = {p for p in before if before[p] != lab.hub.files.get(p)}
    assert changed == {"labels/000/1.txt", "labels/000/2.txt"}
