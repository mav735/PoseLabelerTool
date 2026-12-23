import datetime
import threading
from pathlib import Path
import pytest
from PIL import Image as PILImage
from sqlalchemy import text
import app.inference as inference
from app import fswriter, jobs as jobs_mod
from app.db import make_engine, make_session_factory
from app.models import Image, Job, DedupPair, User
from app.jobs import JobCanceled, cancel, run_job, stop_if_canceled, worker_loop, worker_once
from app.config import Config


def _write_jpg(path: Path, color=(255, 255, 255)):
    PILImage.new("RGB", (64, 64), color).save(path)


def _ds(datasets_root: Path, name: str = "ds"):
    d = datasets_root / name
    (d / "images").mkdir(parents=True)
    (d / "labels").mkdir(parents=True)
    for stem in ("100", "200", "300"):
        _write_jpg(d / "images" / f"{stem}.jpg", (0, 0, 0) if stem == "300" else (255, 255, 255))
        (d / "labels" / f"{stem}.txt").write_text("0 0.5 0.5 0.2 0.2 " + " ".join("0.5 0.5 2" for _ in range(15)))
    return d


LABEL = "0 0.5 0.5 0.2 0.2 " + " ".join("0.5 0.5 2" for _ in range(15))


def _sharded_ds(datasets_root: Path, name: str = "ds-a"):
    """images/000/{100,200}.jpg + images/001/300.jpg, all identical white."""
    d = datasets_root / name
    for shard, stems in (("000", ["100", "200"]), ("001", ["300"])):
        (d / "images" / shard).mkdir(parents=True)
        (d / "labels" / shard).mkdir(parents=True)
        for stem in stems:
            _write_jpg(d / "images" / shard / f"{stem}.jpg")
            (d / "labels" / shard / f"{stem}.txt").write_text(LABEL)
    return d


def _cfg(root, **over):
    (root / "m.pt").write_bytes(b"fake")
    return Config(datasets_root=root, models_root=root, db_url="x", **over)


def _nobody(model, images, conf=0.15, iou_thr=0.45):
    """A model that sees nobody: every labelled person is "missed", score 1.0."""
    return [[] for _ in images]


@pytest.fixture
def blind_model(monkeypatch):
    monkeypatch.setattr(inference, "load_model", lambda p: object())
    monkeypatch.setattr(inference, "run_pred_batch", _nobody)


@pytest.fixture
def other_session(db_session):
    """A second connection: somebody else working while the job runs."""
    engine = make_engine(db_session.get_bind().url)
    s = make_session_factory(engine)()
    yield s
    s.close()
    engine.dispose()


def test_oracle_job_writes_bad_labels(db_session, tmp_path, monkeypatch):
    _ds(tmp_path, "ds")
    db_session.add_all([Image(dataset="ds", stem=s, has_label=True) for s in ("100", "200", "300")])
    db_session.commit()
    monkeypatch.setattr(inference, "load_model", lambda p: object())
    # model predicts nothing -> every labeled image is "missed GT" -> err 1.0 -> flagged
    monkeypatch.setattr(inference, "run_pred_batch", _nobody)
    job = Job(dataset="ds", type="oracle", params={"model": "m.pt", "mode": "a", "threshold": 0.3})
    db_session.add(job); db_session.commit()
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "done"
    txt = (tmp_path / "ds" / "bad_labels.txt").read_text()
    assert txt.count("\n") == 3   # all three flagged
    assert db_session.get(Image, ("ds", "100")).in_bad_labels is True


def test_oracle_job_fails_loudly_when_dataset_dir_is_gone(db_session, tmp_path):
    # No images/ subdirectory -- e.g. the dataset directory vanished between
    # the job being queued and run. Without a readiness guard, image_stems
    # would glob nothing and the oracle would happily write an empty
    # bad_labels.txt, silently clearing every existing flag.
    db_session.add(Image(dataset="ds", stem="100", has_label=True, in_bad_labels=True))
    job = Job(dataset="ds", type="oracle", params={"model": "m.pt", "mode": "a", "threshold": 0.3})
    db_session.add(job); db_session.commit()
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "error"
    assert job.message
    assert not (tmp_path / "ds" / "bad_labels.txt").exists()
    assert db_session.get(Image, ("ds", "100")).in_bad_labels is True  # untouched, not cleared


def test_dedup_job_fails_loudly_when_dataset_dir_is_gone(db_session, tmp_path):
    job = Job(dataset="ds", type="dedup", params={"pool": "all", "thresh": 3.0, "hash": 32})
    db_session.add(job); db_session.commit()
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "error"
    assert job.message


def test_dedup_job_builds_pairs(db_session, tmp_path):
    _ds(tmp_path, "ds")  # 100 & 200 white (near-identical), 300 black (different)
    job = Job(dataset="ds", type="dedup", params={"pool": "all", "thresh": 3.0, "hash": 32})
    db_session.add(job); db_session.commit()
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "done"
    pairs = db_session.query(DedupPair).all()
    # int order 100,200,300: 100 & 200 identical white -> 200 is a dup of 100; 300 black -> new ref.
    assert len(pairs) == 1
    assert pairs[0].keeper_stem == "100" and pairs[0].dup_stem == "200"


def test_dedup_keeper_follows_the_numeric_stem_order(db_session, tmp_path):
    # find_duplicates returns index pairs into the walk order, so the order
    # decides which file the operator is offered for deletion. "9" sorts before
    # "100" numerically and after it lexicographically -- a lexicographic walk
    # swaps the keeper and the duplicate.
    root = tmp_path / "roots"
    d = root / "ds-a"
    (d / "images").mkdir(parents=True)
    for stem in ("9", "100"):
        _write_jpg(d / "images" / f"{stem}.jpg")   # identical white -> one pair
    job = Job(dataset="ds-a", type="dedup", params={"pool": "all", "thresh": 3.0, "hash": 32})
    db_session.add(job); db_session.commit()
    run_job(db_session, _cfg(root), job)
    assert job.status == "done", job.message
    pair = db_session.query(DedupPair).one()
    assert pair.keeper_stem == "9" and pair.dup_stem == "100"


def test_dedup_rerun_does_not_accumulate(db_session, tmp_path):
    _ds(tmp_path, "ds")  # 100 & 200 identical white, 300 black -> exactly 1 pair
    p = {"pool": "all", "thresh": 3.0, "hash": 32}
    j1 = Job(dataset="ds", type="dedup", params=p); db_session.add(j1); db_session.commit()
    run_job(db_session, _cfg(tmp_path), j1)
    j2 = Job(dataset="ds", type="dedup", params=p); db_session.add(j2); db_session.commit()
    run_job(db_session, _cfg(tmp_path), j2)
    assert db_session.query(DedupPair).filter_by(status="todo").count() == 1  # not 2
    assert j2.result["pairs"] == 1


def test_dedup_pairs_carry_the_job_dataset(db_session, tmp_path, monkeypatch):
    root = tmp_path / "roots"
    d = root / "ds-a"
    (d / "images").mkdir(parents=True)
    for stem in ("100", "101"):
        _write_jpg(d / "images" / f"{stem}.jpg")
    cfg = _cfg(root)
    job = Job(dataset="ds-a", type="dedup", params={"pool": "all"}, status="queued")
    db_session.add(job)
    db_session.commit()
    run_job(db_session, cfg, job)
    assert job.status == "done"
    for pair in db_session.query(DedupPair).all():
        assert pair.dataset == "ds-a"


def test_oracle_does_not_touch_other_datasets_flags(db_session, tmp_path, monkeypatch):
    _ds(tmp_path, "ds-a")
    db_session.add_all([Image(dataset="ds-a", stem=s, has_label=True) for s in ("100", "200", "300")])
    # ds-b's stem ("999") is never in ds-a's run, so an unfiltered loop would still
    # clear it to False; the dataset filter must leave it alone entirely.
    db_session.add(Image(dataset="ds-b", stem="999", in_bad_labels=True))
    db_session.commit()
    monkeypatch.setattr(inference, "load_model", lambda p: object())
    # model predicts nothing -> every labeled image is "missed GT" -> err 1.0 -> flagged
    monkeypatch.setattr(inference, "run_pred_batch", _nobody)
    job = Job(dataset="ds-a", type="oracle", params={"model": "m.pt", "mode": "a", "threshold": 0.3})
    db_session.add(job); db_session.commit()
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "done"
    assert db_session.get(Image, ("ds-b", "999")).in_bad_labels is True


def test_dedup_leaves_other_datasets_pending_pairs(db_session, tmp_path):
    _ds(tmp_path, "ds-a")  # 100 & 200 white (near-identical) -> produces a todo pair, pool "all"
    other = DedupPair(dataset="ds-b", keeper_stem="1", dup_stem="2", diff=0.0, pool="all", status="todo")
    db_session.add(other)
    db_session.commit()
    other_id = other.id
    job = Job(dataset="ds-a", type="dedup", params={"pool": "all", "thresh": 3.0, "hash": 32})
    db_session.add(job); db_session.commit()
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "done"
    row = db_session.get(DedupPair, other_id)
    assert row is not None
    assert row.status == "todo"


def test_dedup_reads_images_from_shards(db_session, tmp_path):
    # A flat walk sees nothing here, so every count below must be non-zero and
    # exact: "it ran" is not evidence that it read the shards.
    root = tmp_path / "roots"
    d = _sharded_ds(root, "ds-a")
    job = Job(dataset="ds-a", type="dedup", params={"pool": "all", "thresh": 3.0, "hash": 32})
    db_session.add(job)
    db_session.commit()
    run_job(db_session, _cfg(root), job)
    assert job.status == "done", job.message
    assert job.total == 3               # all three sharded images were walked
    assert job.result["pairs"] == 2     # identical white -> 200 and 300 dup 100
    rows = db_session.query(DedupPair).order_by(DedupPair.id).all()
    assert [(r.keeper_stem, r.dup_stem) for r in rows] == [("100", "200"), ("100", "300")]


def test_oracle_reads_images_and_labels_from_shards(db_session, tmp_path, monkeypatch):
    # Same shape as the dedup test: a flat walk yields no pairs, so the oracle
    # would flag nothing and write an empty bad_labels.txt.
    root = tmp_path / "roots"
    d = _sharded_ds(root, "ds-a")
    db_session.add_all([Image(dataset="ds-a", stem=st, shard=sh, has_label=True)
                        for sh, st in (("000", "100"), ("000", "200"), ("001", "300"))])
    db_session.commit()
    monkeypatch.setattr(inference, "load_model", lambda p: object())
    # predicts nothing -> every labeled image is "missed GT" -> err 1.0 -> flagged
    monkeypatch.setattr(inference, "run_pred_batch", _nobody)
    job = Job(dataset="ds-a", type="oracle",
              params={"model": "m.pt", "mode": "a", "threshold": 0.3})
    db_session.add(job)
    db_session.commit()
    run_job(db_session, _cfg(root), job)
    assert job.status == "done", job.message
    assert job.total == 3
    assert job.result == {"flagged": 3, "skipped": 0}
    lines = (d / "bad_labels.txt").read_text().splitlines()
    assert sorted(ln.split()[0] for ln in lines) == ["100", "200", "300"]
    assert db_session.get(Image, ("ds-a", "300")).in_bad_labels is True


STEMS = [str(n) for n in range(100, 140)]       # 40 images: 5% of them is 2


def _many(root, session, bad=()):
    """40 labelled images; those in `bad` are flagged from an earlier run."""
    d = root / "ds"
    (d / "images").mkdir(parents=True)
    (d / "labels").mkdir()
    for st in STEMS:
        _write_jpg(d / "images" / f"{st}.jpg")
        (d / "labels" / f"{st}.txt").write_text(LABEL)
        session.add(Image(dataset="ds", stem=st, has_label=True, in_bad_labels=st in bad,
                          flag_score=0.5 if st in bad else None,
                          flag_reason="old" if st in bad else None))
    (d / "bad_labels.txt").write_text("".join(f"{st} 0.5000 old\n" for st in bad))
    session.commit()
    return d


def _oracle(session, **params):
    job = Job(dataset="ds", type="oracle", params={"model": "m.pt", **params})
    session.add(job); session.commit()
    return job


def _flags(session, *stems):
    session.expire_all()
    rows = [session.get(Image, ("ds", st)) for st in stems]
    return [(r.in_bad_labels, r.flag_score, r.flag_reason) for r in rows]


def test_oracle_writes_the_score_and_the_reason(db_session, tmp_path, blind_model):
    d = _many(tmp_path, db_session, bad=["100"])
    (d / "labels" / "100.txt").write_text("")       # background, and the model agrees
    run_job(db_session, _cfg(tmp_path), _oracle(db_session))
    assert _flags(db_session, "100", "101") == [(False, None, None), (True, 1.0, "missed 1 GT")]
    assert "101 1.0000 missed 1 GT" in (d / "bad_labels.txt").read_text().splitlines()


@pytest.mark.parametrize("label, reason", [
    ("0 0.5 0.5 0.1 abc", "columns"),
    (LABEL.replace("0.2 0.2", "0.2 oops", 1), "not a number"),
    (LABEL.replace("0.5 0.5 2", "1.4 0.5 2", 1), "outside the image"),
    (b"\xff\xfe\x00", "not text"),
])
def test_oracle_puts_a_label_the_trainer_refuses_first(db_session, tmp_path, monkeypatch,
                                                      label, reason):
    d = _many(tmp_path, db_session)
    (d / "labels" / "120.txt").write_bytes(label if isinstance(label, bytes) else label.encode())
    monkeypatch.setattr(inference, "load_model", lambda p: object())
    monkeypatch.setattr(inference, "run_pred_batch", _nobody)
    job = _oracle(db_session)
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "done", job.message
    [(flagged, score, why)] = _flags(db_session, "120")
    assert flagged and reason in why
    assert score == max(s for _, s, _ in _flags(db_session, *STEMS))


def test_oracle_uses_the_configured_confidence_and_threshold(db_session, tmp_path, monkeypatch):
    _many(tmp_path, db_session)
    seen = set()

    def run(model, images, conf=0.15, iou_thr=0.45):
        seen.add(conf)
        return [[] for _ in images]
    monkeypatch.setattr(inference, "load_model", lambda p: object())
    monkeypatch.setattr(inference, "run_pred_batch", run)
    job = _oracle(db_session)
    run_job(db_session, _cfg(tmp_path, oracle_conf=0.4, oracle_threshold=1.5), job)
    assert seen == {0.4}
    assert job.result["flagged"] == 0        # every score is 1.0


@pytest.mark.parametrize("params", [
    {"threshold": 0}, {"threshold": "0,3"}, {"threshold": True}, {"mode": "c"},
    {"model": "gone.pt"}, {"model": "../m.pt"}, {"model": None}])
def test_oracle_refuses_bad_parameters(db_session, tmp_path, blind_model, params):
    d = _many(tmp_path, db_session, bad=["100"])
    job = _oracle(db_session, **params)
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "error" and job.message
    assert (d / "bad_labels.txt").read_text() == "100 0.5000 old\n"


def _failing_on(stems, d):
    """A model that fails on these images, whatever batch they come in."""
    PALE = 200
    for st in stems:
        _write_jpg(d / "images" / f"{st}.jpg", (PALE, PALE, PALE))

    def run(model, images, conf=0.15, iou_thr=0.45):
        if any(im.mean() < 250 for im in images):
            raise RuntimeError("CUDA out of memory")
        return [[] for _ in images]
    return run


def test_a_list_line_belongs_to_a_stem_that_may_contain_spaces():
    assert jobs_mod._is_about("my photo 0.5000 kd=0.1", {"my photo"})
    assert not jobs_mod._is_about("my photo 0.5000 kd=0.1", {"photo", "0.5000"})
    assert not jobs_mod._is_about("", {"my photo"})


def test_a_failed_image_keeps_its_old_flag(db_session, tmp_path, monkeypatch):
    d = _many(tmp_path, db_session, bad=["100"])
    monkeypatch.setattr(inference, "load_model", lambda p: object())
    monkeypatch.setattr(inference, "run_pred_batch", _failing_on(["100"], d))
    (d / "images" / "101.jpg").write_bytes(b"")
    job = _oracle(db_session)
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "done", job.message
    assert job.result == {"flagged": 38, "skipped": 2}
    assert _flags(db_session, "100", "101") == [(True, 0.5, "old"), (False, None, None)]
    assert "100 0.5000 old" in (d / "bad_labels.txt").read_text().splitlines()


def test_an_oracle_that_mostly_fails_changes_nothing(db_session, tmp_path, monkeypatch):
    d = _many(tmp_path, db_session, bad=["139"])
    monkeypatch.setattr(inference, "load_model", lambda p: object())
    monkeypatch.setattr(inference, "run_pred_batch", _failing_on(["100", "101", "102"], d))
    job = _oracle(db_session)
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "error"
    assert "CUDA out of memory" in job.message
    assert (d / "bad_labels.txt").read_text() == "139 0.5000 old\n"
    assert _flags(db_session, "100", "139") == [(False, None, None), (True, 0.5, "old")]


def test_oracle_leaves_alone_what_was_reviewed_while_it_ran(db_session, tmp_path, monkeypatch,
                                                          other_session):
    d = _many(tmp_path, db_session, bad=["100", "101", "102"])
    (d / "reviewed_keep.txt").write_text("102\n")
    db_session.get(Image, ("ds", "102")).approved = True
    db_session.commit()

    def run(model, images, conf=0.15, iou_thr=0.45):
        rows = {st: other_session.get(Image, ("ds", st)) for st in ("100", "102", "103", "104")}
        rows["100"].approved = True         # kept, still in the list of this task
        rows["103"].approved = True         # kept, was never flagged
        rows["104"].deleted = True          # dropped
        rows["102"].approved = False        # the approval was undone
        other_session.commit()
        return [[] for _ in images]
    monkeypatch.setattr(inference, "load_model", lambda p: object())
    monkeypatch.setattr(inference, "run_pred_batch", run)
    job = _oracle(db_session)
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "done", job.message
    assert _flags(db_session, "100", "101", "102", "103", "104") == [
        (True, 0.5, "old"), (True, 1.0, "missed 1 GT"), (True, 0.5, "old"),
        (False, None, None), (False, None, None)]
    listed = {ln.split()[0] for ln in (d / "bad_labels.txt").read_text().splitlines()}
    assert listed == set(STEMS) - {"103", "104"}
    assert job.result["flagged"] == 36


def test_a_new_oracle_run_clears_what_was_finished_before(db_session, tmp_path, blind_model):
    d = _many(tmp_path, db_session, bad=["100"])
    (d / "reviewed_keep.txt").write_text("100\n")
    db_session.get(Image, ("ds", "100")).approved = True
    db_session.commit()
    run_job(db_session, _cfg(tmp_path), _oracle(db_session))
    assert _flags(db_session, "100") == [(False, None, None)]
    assert "100" not in (d / "bad_labels.txt").read_text()


def test_canceling_an_oracle_changes_nothing(db_session, tmp_path, monkeypatch, other_session):
    d = _many(tmp_path, db_session, bad=["100"])
    job = _oracle(db_session)
    calls = []

    def run(model, images, conf=0.15, iou_thr=0.45):
        calls.append(len(images))
        if len(calls) == 1:
            cancel(other_session, job.id)
        return [[] for _ in images]
    monkeypatch.setattr(inference, "load_model", lambda p: object())
    monkeypatch.setattr(inference, "run_pred_batch", run)
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "canceled"
    assert len(calls) < 3                           # it stopped between batches
    assert (d / "bad_labels.txt").read_text() == "100 0.5000 old\n"
    assert _flags(db_session, "100", "101") == [(True, 0.5, "old"), (False, None, None)]


def test_a_cancel_waits_while_the_results_are_written(db_session, tmp_path, blind_model,
                                                     monkeypatch, other_session):
    _many(tmp_path, db_session)
    job = _oracle(db_session)
    answers, threads = [], []

    def late_cancel():
        try:
            answers.append(cancel(other_session, job.id))
        except jobs_mod.JobConflict as e:
            answers.append(e)

    def stop_then_late_cancel(session, job, hold=False):
        stop_if_canceled(session, job, hold=hold)
        if job.processed == len(STEMS):             # all is decided, nothing is written yet
            threads.append(threading.Thread(target=late_cancel))
            threads[0].start()
            threads[0].join(0.3)
            assert not answers
    monkeypatch.setattr(jobs_mod, "stop_if_canceled", stop_then_late_cancel)
    run_job(db_session, _cfg(tmp_path), job)
    threads[0].join(5)
    assert job.status == "done"
    assert "already finished" in str(answers[0])


def test_a_failed_write_changes_no_flag(db_session, tmp_path, blind_model, monkeypatch):
    d = _many(tmp_path, db_session, bad=["100"])

    def full(ds_dir, lines):
        raise OSError(28, "No space left on device")
    monkeypatch.setattr(fswriter, "write_bad_labels", full)
    job = _oracle(db_session)
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "error" and "No space left" in job.message
    assert _flags(db_session, "100", "101") == [(True, 0.5, "old"), (False, None, None)]
    assert (d / "bad_labels.txt").read_text() == "100 0.5000 old\n"


def _cut_connection(victim, other):
    """What a database restart does to a job's connection."""
    pid = victim.scalar(text("SELECT pg_backend_pid()"))
    other.execute(text("SELECT pg_terminate_backend(:p)"), {"p": pid})
    other.commit()


def test_a_lost_connection_while_committing_puts_the_list_back(db_session, tmp_path, blind_model,
                                                              monkeypatch, other_session):
    d = _many(tmp_path, db_session, bad=["100"])
    write = fswriter.write_bad_labels

    def cut_after_write(ds_dir, lines):
        write(ds_dir, lines)
        if len(lines) > 1:
            _cut_connection(db_session, other_session)
    monkeypatch.setattr(fswriter, "write_bad_labels", cut_after_write)
    job = _oracle(db_session)
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "error"
    assert (d / "bad_labels.txt").read_text() == "100 0.5000 old\n"
    assert _flags(db_session, "100", "101") == [(True, 0.5, "old"), (False, None, None)]


def test_a_database_error_does_not_leave_the_job_running(db_session, tmp_path, monkeypatch,
                                                        other_session, caplog):
    _many(tmp_path, db_session)

    def run(model, images, conf=0.15, iou_thr=0.45):
        _cut_connection(db_session, other_session)
        return [[] for _ in images]
    monkeypatch.setattr(inference, "load_model", lambda p: object())
    monkeypatch.setattr(inference, "run_pred_batch", run)
    job = _oracle(db_session)
    run_job(db_session, _cfg(tmp_path), job)
    other_session.expire_all()
    seen = other_session.get(Job, job.id)
    assert seen.status == "error"
    assert "database" in seen.message and "SELECT" not in seen.message
    assert any(r.exc_info for r in caplog.records)


def test_an_orphaned_job_starts_over_but_not_forever(db_session, tmp_path, blind_model):
    # "running" with an idle worker: a restart or a database outage cut it off.
    _many(tmp_path, db_session)
    job = _oracle(db_session)
    for _ in range(jobs_mod.MAX_REQUEUES):
        job.status, job.processed = "running", 7
        db_session.commit()
        jobs_mod._requeue_orphans(db_session, jobs_mod.COMPUTE_TYPES)
        assert (job.status, job.processed) == ("queued", 0)
    job.status = "running"; db_session.commit()
    jobs_mod._requeue_orphans(db_session, jobs_mod.COMPUTE_TYPES)
    assert job.status == "error" and "start it again" in job.message


def test_the_worker_picks_an_orphan_up_again(db_session, tmp_path, blind_model):
    _many(tmp_path, db_session)
    job = _oracle(db_session)
    job.status = "running"
    db_session.add(Job(dataset="ds", type="sync", params={}, status="running"))
    db_session.commit()
    assert worker_once(lambda: db_session, _cfg(tmp_path)) == job.id
    assert db_session.get(Job, job.id).status == "done"
    # The other lane has a worker of its own, which may well be busy with this.
    assert db_session.query(Job).filter_by(type="sync").one().status == "running"


def test_the_worker_loop_survives_and_logs(monkeypatch, caplog):
    class Stop:
        rounds = 0

        def wait(self, seconds):
            self.rounds += 1
            return self.rounds > 3
    calls = []

    def broken(session_factory, cfg, lane):
        calls.append(lane)
        raise RuntimeError("no database")
    monkeypatch.setattr(jobs_mod, "worker_once", broken)
    worker_loop(None, None, "compute", Stop())
    assert calls == ["compute"] * 3
    assert "no database" in caplog.text


def test_stop_if_canceled_sees_what_others_committed(db_session, other_session):
    job = Job(dataset="ds", type="download", params={}, status="running")
    db_session.add(job); db_session.commit()
    stop_if_canceled(db_session, job)
    cancel(other_session, job.id)
    with pytest.raises(JobCanceled):
        stop_if_canceled(db_session, job)


def _dedup(session, **params):
    job = Job(dataset="ds", type="dedup", params=params)
    session.add(job); session.commit()
    return job


def _pairs(session, **where):
    return [(p.keeper_stem, p.dup_stem) for p in
            session.query(DedupPair).filter_by(**where).order_by(DedupPair.id)]


def test_dedup_skips_images_it_cannot_read(db_session, tmp_path):
    d = _ds(tmp_path, "ds")
    (d / "images" / "150.jpg").write_bytes(b"")
    (d / "images" / "160.jpg").symlink_to(d / "images" / "dropped.jpg")    # listed, then gone
    (d / "images" / "170.jpg").write_bytes(b"not a picture")
    job = _dedup(db_session)
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "done", job.message
    assert job.result["pairs"] == 1
    assert _pairs(db_session) == [("100", "200")]


def test_dedup_does_not_queue_a_pair_with_a_dropped_image(db_session, tmp_path, monkeypatch):
    _ds(tmp_path, "ds")
    db_session.add(Image(dataset="ds", stem="200", deleted=True)); db_session.commit()
    job = _dedup(db_session)
    run_job(db_session, _cfg(tmp_path), job)
    assert job.result["pairs"] == 0
    assert _pairs(db_session) == []


def test_dedup_uses_the_configured_defaults(db_session, tmp_path, monkeypatch):
    from app import dedup
    _ds(tmp_path, "ds")
    seen = []
    monkeypatch.setattr(dedup, "signature", lambda path, hs: seen.append(hs))
    monkeypatch.setattr(dedup, "find_duplicates", lambda sigs, thresh: seen.append(thresh) or [])
    run_job(db_session, _cfg(tmp_path, dedup_hash=16, dedup_thresh=7.5), _dedup(db_session))
    assert seen == [16, 16, 16, 7.5]


@pytest.mark.parametrize("params", [{"thresh": 0}, {"thresh": "3,5"}, {"hash": 5000},
                                    {"hash": 32.5}, {"pool": "some"}])
def test_dedup_refuses_bad_parameters(db_session, tmp_path, params):
    _ds(tmp_path, "ds")
    job = _dedup(db_session, **params)
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "error" and job.message


def test_a_dedup_rerun_leaves_decided_and_open_pairs_alone(db_session, tmp_path):
    root = tmp_path
    d = root / "ds"
    (d / "images").mkdir(parents=True)
    for st in ("100", "101", "102", "103", "104"):
        _write_jpg(d / "images" / f"{st}.jpg")          # all alike: 100 pairs with each other one
    now = datetime.datetime.now(datetime.timezone.utc)
    user = User(username="anna"); db_session.add(user); db_session.flush()
    old = now - datetime.timedelta(hours=1)
    db_session.add_all([
        DedupPair(dataset="ds", keeper_stem="101", dup_stem="100", diff=0, pool="bad",
                  status="done", action="keep"),        # decided, the other way round
        DedupPair(dataset="ds", keeper_stem="100", dup_stem="102", diff=0, pool="all",
                  status="leased", user_id=user.id, leased_at=now),
        DedupPair(dataset="ds", keeper_stem="100", dup_stem="103", diff=0, pool="bad",
                  status="leased", user_id=user.id, leased_at=old),     # abandoned
        DedupPair(dataset="ds", keeper_stem="100", dup_stem="104", diff=0, pool="all",
                  status="done", action="gone"),        # nobody decided that one
    ])
    db_session.commit()
    job = _dedup(db_session)
    run_job(db_session, _cfg(root), job)
    assert job.status == "done", job.message
    assert _pairs(db_session, status="todo") == [("100", "103"), ("100", "104")]
    assert _pairs(db_session, status="leased") == [("100", "102")]
    assert job.result["pairs"] == 2


def test_canceling_dedup_keeps_the_old_queue(db_session, tmp_path, monkeypatch, other_session):
    from app import dedup
    _ds(tmp_path, "ds")
    db_session.add(DedupPair(dataset="ds", keeper_stem="100", dup_stem="300", diff=1,
                             pool="all", status="todo"))
    job = _dedup(db_session)
    monkeypatch.setattr(dedup, "signature", lambda path, hs: cancel(other_session, job.id) and None)
    run_job(db_session, _cfg(tmp_path), job)
    assert job.status == "canceled"
    assert _pairs(db_session) == [("100", "300")]
