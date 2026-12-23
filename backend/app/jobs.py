import datetime
import logging
import math
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from sqlalchemy import String, any_, case, literal, or_, select
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.exc import SQLAlchemyError
from app import inference, oracle, dedup, dedup_queue, fswriter
from app.labels import parse_label
from app.dataset import read_stem_list
from app.dataset_paths import iter_image_files, image_path, label_path
from app.datasets_mgr import safe_dataset_path, is_ready
from app.models import Image, Job
from app.models_fs import safe_model_path

log = logging.getLogger(__name__)

UNFINISHED = ("queued", "running")

# How often a job may lose its worker (a restart, a database outage) and start
# over. Past that the job itself is probably what brings the server down.
MAX_REQUEUES = 3

# Frames per model call. On the GPU this is several times faster than one by
# one, and larger batches gain nothing.
BATCH = 16
# With more failures than this the oracle's answer is about the model or the
# disk, not about the labels.
MAX_FAILED = 0.05


class JobConflict(Exception):
    """The request does not fit the state of the jobs. The text is for the user."""


def _progress(session, job, processed: int) -> None:
    stop_if_canceled(session, job)
    job.processed = processed
    session.commit()


def _positive(params, key, default):
    v = params.get(key)
    if v is None:
        return default
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not 0 < v < math.inf:
        raise ValueError(f"{key} must be a number above 0")
    return v


def _choice(params, key, allowed):
    v = params.get(key)
    if v is None:
        return allowed[0]
    if v not in allowed:
        raise ValueError(f"{key} must be one of: {', '.join(allowed)}")
    return v


def check_params(cfg, kind: str, params: dict) -> dict:
    """The parameters an oracle or dedup job runs with, defaults filled in.

    Raises ValueError with a sentence for the user.
    """
    if kind == "oracle":
        model = params.get("model")
        if not model or not isinstance(model, str):
            raise ValueError("choose a model for the oracle")
        if not safe_model_path(cfg.models_root, model).is_file():
            raise ValueError(f"there is no model {model!r} on the server")
        return {"model": model, "mode": _choice(params, "mode", ("a", "b")),
                "threshold": _positive(params, "threshold", cfg.oracle_threshold)}
    side = _positive(params, "hash", cfg.dedup_hash)
    if side != int(side) or not 8 <= side <= 64:
        raise ValueError("hash must be a whole number from 8 to 64")
    return {"pool": _choice(params, "pool", ("all", "model", "bad")),
            "thresh": _positive(params, "thresh", cfg.dedup_thresh), "hash": int(side)}


def enqueue(session, dataset: str, kind: str, params: dict) -> Job:
    """Queue an oracle or dedup job, unless one is unfinished for this dataset."""
    dedup_queue.advisory_lock(session, f"job:{kind}:{dataset}")
    if session.scalar(select(Job.id).where(Job.dataset == dataset, Job.type == kind,
                                           Job.status.in_(UNFINISHED)).limit(1)) is not None:
        what = "the oracle" if kind == "oracle" else "a search for duplicates"
        raise JobConflict(f"{what} is already queued or running for this dataset")
    job = Job(dataset=dataset, type=kind, params=params, status="queued")
    session.add(job)
    session.commit()
    return job


def cancel(session, job_id: int) -> str:
    """Cancel a job; returns what the user should know about it.

    A running job notices at its next stop_if_canceled. A transfer that is past
    its last safe point still finishes, and then says so with status "done".
    """
    job = session.get(Job, job_id, with_for_update=True)
    if job is None:
        raise LookupError(job_id)
    if job.status in ("done", "error"):
        raise JobConflict("this job has already finished")
    message = "canceled"
    if job.status == "running" and job.type in TRANSFER_TYPES:
        message = ("the transfer stops at the next safe point; "
                   "a commit that is already on its way to the hub still goes through")
    job.status = "canceled"
    session.commit()
    return message


def job_info(job: Job) -> dict:
    return {"id": job.id, "dataset": job.dataset, "type": job.type, "status": job.status,
            "processed": job.processed, "total": job.total, "message": job.message,
            "result": job.result, "meta": job.meta}


def recent_jobs(session, limit: int = 20) -> list[Job]:
    """Unfinished jobs first, then the newest."""
    return list(session.scalars(select(Job).order_by(
        case((Job.status.in_(UNFINISHED), 0), else_=1), Job.id.desc()).limit(limit)))


def _ordered_images(ds_dir) -> list:
    """(shard, stem) for every image, in the order image_stems has always used.

    Numeric stems sort numerically, not lexicographically ("9" before "100").
    find_duplicates returns index pairs into this order, so the order decides
    which member of a duplicate pair is the keeper and which is the one the
    operator is offered for deletion.
    """
    return sorted(iter_image_files(ds_dir),
                  key=lambda p: (p[0], (0, int(p[1])) if p[1].isdigit() else (1, p[1])))


def _gt_pixels(text, w, h):
    out = []
    for inst in parse_label(text):
        out.append({
            "bbox": (inst.cx * w, inst.cy * h, inst.w * w, inst.h * h),
            "kpts": [(k.x * w, k.y * h, k.v) for k in inst.kpts],
        })
    return out


def _load_frame(ds_dir, shard, stem):
    """(stem, defect, image, gt), or None when the image is gone.

    `defect` says why the trainer would refuse the label. The image is None when
    it cannot be read.
    """
    img, lbl = image_path(ds_dir, shard, stem), label_path(ds_dir, shard, stem)
    try:
        text = lbl.read_text() if lbl.exists() else ""
        defect = oracle.label_defect(text)
    except UnicodeDecodeError:
        defect = "the label file is not text"
    if not img.exists():            # dropped by a reviewer since the run started
        return None
    if defect:
        return stem, defect, None, None
    image = inference.read_image(img)
    if image is None:
        return stem, None, None, None
    h, w = image.shape[:2]
    return stem, None, image, _gt_pixels(text, w, h)


def _frames(ds_dir, pairs):
    """Frames in batches. The next batch is read while the model works on this one."""
    ahead = []
    with ThreadPoolExecutor(4) as pool:
        for i in range(0, len(pairs), BATCH):
            ready, ahead = ahead, [pool.submit(_load_frame, ds_dir, shard, stem)
                                   for shard, stem in pairs[i:i + BATCH]]
            if ready:
                yield [f.result() for f in ready]
        yield [f.result() for f in ahead]


def _predict(model, images, conf) -> list:
    """Per image its predictions, or the exception if the model failed on it."""
    if not images:
        return []
    try:
        return inference.run_pred_batch(model, images, conf=conf)
    except Exception as e:
        if len(images) == 1:
            return [e]
        # Perhaps the batch does not fit into memory, or one image is to blame.
        return [_predict(model, [image], conf)[0] for image in images]


def run_oracle(session, cfg, job, params):
    p = check_params(cfg, "oracle", params)
    ds_dir = safe_dataset_path(cfg.datasets_root, job.dataset)
    approved = read_stem_list(ds_dir / "reviewed_keep.txt")
    pairs = [(sh, st) for sh, st in _ordered_images(ds_dir) if st not in approved]
    model = inference.load_model(str(safe_model_path(cfg.models_root, p["model"])))
    score = oracle.score_image_b if p["mode"] == "b" else oracle.score_image_a
    job.total = len(pairs)
    session.commit()
    scores, defects, failed = {}, {}, {}      # by stem
    walked = 0
    for batch in _frames(ds_dir, pairs):
        walked += len(batch)
        frames = [f for f in batch if f is not None]
        defects.update((stem, defect) for stem, defect, _, _ in frames if defect)
        readable = [(stem, image, gt) for stem, _, image, gt in frames if image is not None]
        failed.update((stem, "the image cannot be read")
                      for stem, defect, image, _ in frames if image is None and not defect)
        found = _predict(model, [image for _, image, _ in readable], cfg.oracle_conf)
        for (stem, _, gt), raw in zip(readable, found):
            if isinstance(raw, Exception):
                failed[stem] = str(raw) or type(raw).__name__
                continue
            scores[stem] = score(gt, [
                {"bbox": _xyxy_to_cxcywh(b), "conf": c,
                 "kpts": [(float(k[0]), float(k[1]), float(k[2])) for k in kp]} for b, c, kp in raw])
        if len(failed) > MAX_FAILED * len(pairs):
            stem, why = failed.popitem()
            raise ValueError(f"{len(failed) + 1} of {walked} images failed, so no flag was changed. "
                             f"The last one, {stem}: {why}")
        _progress(session, job, walked)
    if failed:
        log.warning("oracle job %s skipped %d images: %s", job.id, len(failed),
                    dict(list(failed.items())[:10]))
    # First in the queue: the trainer leaves these images out altogether.
    top = max([1.0, *(sc for sc, _ in scores.values())])
    flagged = {st: found for st, found in scores.items() if found[0] >= p["threshold"]}
    flagged.update((st, (top, defect)) for st, defect in defects.items())
    _write_flags(session, job, ds_dir, approved, failed,
                 judged=scores.keys() | defects.keys(), flagged=flagged)


def _is_about(line: str, stems) -> bool:
    """Whether a list line belongs to one of these stems. A stem may contain spaces."""
    words = line.split()
    return any(" ".join(words[:n]) in stems for n in range(1, len(words) + 1))


def _write_flags(session, job, ds_dir, approved, failed, judged, flagged) -> None:
    """Put the findings into the image rows and bad_labels.txt, and finish the job.

    An image this run has no opinion on keeps the flag it has: one that failed,
    and one that somebody reviewed or brought back while the run was going.
    """
    stop_if_canceled(session, job, hold=True)
    keep = set(failed)
    for row in session.scalars(
            select(Image).where(Image.dataset == job.dataset, or_(
                Image.in_bad_labels, Image.stem == any_(literal(list(flagged), ARRAY(String)))))
            .order_by(Image.stem).with_for_update().execution_options(populate_existing=True)):
        done_before = row.approved and row.stem in approved
        if row.deleted or not (done_before or (row.stem in judged and not row.approved)):
            flagged.pop(row.stem, None)
            if not row.deleted:
                keep.add(row.stem)
            continue
        row.in_bad_labels = row.stem in flagged
        row.flag_score, row.flag_reason = flagged.get(row.stem, (None, None))
    listfile = ds_dir / "bad_labels.txt"
    before = listfile.read_text(errors="replace") if listfile.exists() else None
    lines = [f"{st} {sc:.4f} {reason}" for st, (sc, reason)
             in sorted(flagged.items(), key=lambda f: (-f[1][0], f[0]))]
    lines += [ln for ln in (before or "").splitlines() if _is_about(ln, keep)]
    job.result = {"flagged": len(flagged), "skipped": len(failed)}
    job.status = "done"
    session.flush()
    fswriter.write_bad_labels(ds_dir, lines)
    try:
        session.commit()
    except Exception:
        if before is None:
            listfile.unlink()
        else:
            fswriter.write_bad_labels(ds_dir, before.splitlines())
        raise


def _xyxy_to_cxcywh(b):
    x1, y1, x2, y2 = float(b[0]), float(b[1]), float(b[2]), float(b[3])
    return ((x1 + x2) / 2, (y1 + y2) / 2, x2 - x1, y2 - y1)


def run_dedup(session, cfg, job, params):
    p = check_params(cfg, "dedup", params)
    ds_dir = safe_dataset_path(cfg.datasets_root, job.dataset)
    pairs = _ordered_images(ds_dir)
    if p["pool"] != "all":
        listfile = {"model": "model_labeled.txt", "bad": "bad_labels.txt"}[p["pool"]]
        keep = read_stem_list(ds_dir / listfile)
        pairs = [(sh, st) for sh, st in pairs if st in keep]
    job.total = len(pairs)
    session.commit()
    sigs, valid = [], []
    for i, (shard, stem) in enumerate(pairs, 1):
        sig = dedup.signature(image_path(ds_dir, shard, stem), p["hash"])
        if sig is not None:
            sigs.append(sig); valid.append(stem)
        if i % 50 == 0 or i == len(pairs):
            _progress(session, job, i)
    found = [(valid[ref_i], valid[dup_i], d)
             for ref_i, dup_i, d in dedup.find_duplicates(sigs, p["thresh"])]
    stop_if_canceled(session, job, hold=True)
    queued = dedup_queue.refill(session, job.dataset, p["pool"], found,
                                datetime.datetime.now(datetime.timezone.utc), cfg.lease_timeout)
    job.result = {"pairs": queued, "skipped": len(pairs) - len(valid)}
    job.status = "done"
    session.commit()


TRANSFER_TYPES = ("download", "model_download", "sync", "resolve")
COMPUTE_TYPES = ("oracle", "dedup")


class JobCanceled(Exception):
    """Somebody canceled the job while it ran."""


def stop_if_canceled(session, job, *, hold: bool = False) -> None:
    """Raise JobCanceled if somebody canceled this job. Call it wherever stopping is safe.

    With `hold` a cancel has to wait from here until the next commit: for a job
    that is about to write its results and be done.
    """
    query = select(Job.status).where(Job.id == job.id)
    if session.scalar(query.with_for_update() if hold else query) == "canceled":
        raise JobCanceled("canceled")


def run_job(session, cfg, job, client=None):
    job.status = "running"
    session.commit()
    try:
        if job.type in TRANSFER_TYPES:
            # No readiness guard here. A download runs precisely because the
            # dataset is NOT ready; requiring readiness would deadlock it.
            from app.hf.client import make_client
            from app.hf.download import run_download
            from app.hf.resolve import run_resolve
            from app.hf.sync import run_sync
            c = client if client is not None else make_client()
            if job.type == "download":
                run_download(session, cfg, job, c)
            elif job.type == "sync":
                run_sync(session, cfg, job, c)
            elif job.type == "resolve":
                run_resolve(session, cfg, job, c)
            else:
                run_model_download(session, cfg, job, job.params, c)
        else:
            # safe_dataset_path only validates the name; it does not check
            # that the directory is actually ready, unlike the API's
            # _dataset_dir. If the dataset's directory disappeared between
            # the job being queued and run, image_stems would silently glob
            # an empty/missing dir and the oracle would write an empty
            # bad_labels.txt, clearing every flag. Fail loudly instead.
            if not is_ready(safe_dataset_path(cfg.datasets_root, job.dataset)):
                raise ValueError(f"dataset not ready: {job.dataset!r}")
            if job.type == "oracle":
                run_oracle(session, cfg, job, job.params)
            elif job.type == "dedup":
                run_dedup(session, cfg, job, job.params)
            else:
                raise ValueError(f"unknown job type: {job.type}")
        job.status = "done"
        session.commit()
    except Exception as e:
        # Without the rollback a database error would make the lines below fail
        # too, and the job would stay "running" with nobody working on it.
        session.rollback()
        session.refresh(job, with_for_update=True)
        if job.status == "canceled":
            session.rollback()
            return
        log.exception("job %s (%s, dataset %r) failed", job.id, job.type, job.dataset)
        job.status = "error"
        job.message = ("the database failed while this job was running; start it again"
                       if isinstance(e, SQLAlchemyError) else (str(e) or type(e).__name__)[:500])
        session.commit()


def run_model_download(session, cfg, job, params, client) -> None:
    """Fetch one model file into models_root."""
    from app.catalog import load_catalog
    from app.hf.download import ProgressSink
    name = params.get("model", "")
    cat = load_catalog(cfg.catalog_path)
    entry = next((m for m in cat.models if m.name == name), None)
    if entry is None:
        raise ValueError(f"model not in catalog: {name!r}")
    if not entry.repo or not entry.file:
        raise ValueError(f"model has no repo or file: {name!r}")
    dest = Path(cfg.models_root)
    dest.mkdir(parents=True, exist_ok=True)
    # The size of this file, not of the repo: a model repo may hold several
    # checkpoints and we fetch exactly one.
    sink = ProgressSink(session, job, client.file_size(entry.repo, entry.file))
    try:
        client.fetch_file(entry.repo, entry.file, dest, on_bytes=sink.add)
    finally:
        sink.flush()
    job.result = {"file": entry.file, "bytes": job.processed}
    session.commit()


def _requeue_orphans(session, types) -> None:
    """Start over the jobs of a lane that lost their worker.

    A lane has a single worker, so when it looks for work, whatever is still
    "running" was cut off by a restart or a database outage.
    """
    for job in session.scalars(select(Job).where(Job.status == "running", Job.type.in_(types))
                               .with_for_update()):
        times = job.params.get("requeued", 0) + 1
        if times > MAX_REQUEUES:
            job.status = "error"
            job.message = (f"the server stopped {times} times while this job was running; "
                           "start it again if you still need it")
        else:
            job.status, job.processed = "queued", 0
            job.params = {**job.params, "requeued": times}
        log.warning("job %s (%s) lost its worker, now %s", job.id, job.type, job.status)
    session.commit()


def worker_once(session_factory, cfg, lane: str = "compute"):
    types = TRANSFER_TYPES if lane == "transfer" else COMPUTE_TYPES
    session = session_factory()
    try:
        _requeue_orphans(session, types)
        job = session.execute(
            select(Job).where(Job.status == "queued", Job.type.in_(types))
            .order_by(Job.id).with_for_update(skip_locked=True).limit(1)
        ).scalars().first()
        if job is None:
            return None
        run_job(session, cfg, job)
        return job.id
    finally:
        session.close()


def worker_loop(session_factory, cfg, lane: str, stop) -> None:
    """Run the jobs of one lane until the event `stop` is set, whatever goes wrong."""
    pause = 2.0
    while not stop.wait(pause):
        try:
            worker_once(session_factory, cfg, lane=lane)
            pause = 2.0
        except Exception:
            log.exception("the %s worker failed, trying again", lane)
            pause = 5.0
