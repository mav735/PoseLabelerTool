import datetime
import hashlib
import logging
import os
import threading
from asyncio import get_running_loop
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from typing import Annotated
from fastapi import FastAPI, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel
from sqlalchemy import func, inspect as sa_inspect, select, text as sa_text, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import DataError
from starlette.staticfiles import NotModifiedResponse
from app.deps import change_session, get_config, get_engine, get_session
from app.models import (Check, Lease, PredCache, Job, Image, DedupPair, PendingChange, Review, User)
from app.dataset import image_dims, scan
from app.datasets_mgr import safe_dataset_path, is_ready
from app.dataset_paths import image_path, trash_image_path
from app import (actions, datasets_mgr, dedup_queue, fswriter, gallery, inference, leasing,
                 quality, users, jobs as jobs_mod)
from app.catalog import (load_catalog_safe, add_dataset, is_repo_id, strip_hub_url,
                         DatasetEntry, CatalogError)
from app.hf import changes
from app.hf.download import overwrites_work
from app.hf.resolve import nothing_to_resolve
from app.hf.sync import refusal
from app.models_fs import list_models, safe_model_path
from app.payloads import label_payload
from app.sync_state import is_diverged
from app.schemas import (Action, LoginReq, LeaseReq, HeartbeatReq, SubmitReq, UndoReq, ReleaseReq,
                         StemReq, PurgeReq, JobReq, DedupNextReq, DedupResolveReq,
                         DedupReleaseReq, OpenReq, SettleReq, ShareReq, Task)

log = logging.getLogger(__name__)

# The longest pause between automatic attempts at a sync that keeps failing.
SYNC_BACKOFF_MAX = datetime.timedelta(hours=1)

# The browser may keep a picture, but asks every time whether it is still the same.
REVALIDATE = {"Cache-Control": "private, no-cache"}

# A page of the gallery asks for 60 thumbnails at once. On the threads that answer
# all other requests, a save would have to wait until they are done.
_thumb_threads = ThreadPoolExecutor(4, thread_name_prefix="thumb")


class _AddDatasetReq(BaseModel):
    name: str
    repo: str | None = None
    revision: str = "main"


def now_utc() -> datetime.datetime:
    return datetime.datetime.now(datetime.timezone.utc)


def _dataset_dir(name: str) -> Path:
    cfg = get_config()
    try:
        path = safe_dataset_path(cfg.datasets_root, name)
    except ValueError:
        raise HTTPException(status_code=400, detail="bad dataset")
    if not is_ready(path):
        raise HTTPException(status_code=404, detail="dataset not ready")
    return path


def _image_row(session, dataset: str, stem: str) -> Image:
    if not fswriter.is_valid_stem(stem):
        raise HTTPException(status_code=400, detail="bad stem")
    row = session.get(Image, (dataset, stem))
    if row is None:
        raise HTTPException(status_code=404, detail="unknown image")
    return row


def _shard_for(session, dataset: str, stem: str) -> str:
    """Resolve a stem's shard from the database.

    The shard is never accepted from the client: the dataset name is already
    one client-supplied path component, and a second would double the surface.
    """
    return _image_row(session, dataset, stem).shard


def _trash_shard_for(session, ds_dir: Path, dataset: str, stem: str) -> str:
    """The shard of a trashed image, which need not have a row any more."""
    if not fswriter.is_valid_stem(stem):
        raise HTTPException(status_code=400, detail="bad stem")
    row = session.get(Image, (dataset, stem))
    shard = fswriter.find_in_trash(ds_dir, stem, row.shard if row else "")
    if shard is None:
        raise HTTPException(status_code=404, detail="this image is not in the trash")
    return shard


def _require_user(session, user_id: int) -> None:
    # The browser remembers its user; the database may have been replaced since.
    if session.get(User, user_id) is None:
        raise HTTPException(status_code=401, detail="unknown user")


@contextmanager
def _explained():
    """Turn what can go wrong with one image into an answer for the user."""
    try:
        yield
    except actions.UnknownImage:
        raise HTTPException(status_code=404, detail="unknown image")
    except leasing.Refused as e:
        raise HTTPException(status_code=409, detail=str(e))
    except OSError as e:
        log.exception("cannot write to the dataset")
        raise HTTPException(status_code=500,
                            detail=f"The server could not write the files: {e.strerror}")


def _is_known(request: Request, etag: str) -> bool:
    tags = request.headers.get("if-none-match", "").split(",")
    return etag in (tag.strip().removeprefix("W/") for tag in tags)


def _image_response(request: Request, path: Path) -> Response:
    kind = "image/png" if path.suffix.lower() == ".png" else "image/jpeg"
    try:
        response = FileResponse(path, media_type=kind, stat_result=path.stat(),
                                headers=REVALIDATE)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="not found")
    if _is_known(request, response.headers["etag"]):
        return NotModifiedResponse(response.headers)
    return response


def _thumb_response(request: Request, session, dataset: str, stem: str) -> Response:
    ds_dir = _dataset_dir(dataset)
    row = session.get(Image, (dataset, stem))
    if row is not None and not row.deleted:
        path = image_path(ds_dir, row.shard, stem)
    else:
        path = trash_image_path(ds_dir, _trash_shard_for(session, ds_dir, dataset, stem), stem)
    session.commit()            # frees the connection while the picture is made
    try:
        version = inference.file_version(path)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="not found")
    headers = {**REVALIDATE, "ETag": f'"{version}-{gallery.THUMB_SIDE}"'}
    if _is_known(request, headers["ETag"]):
        return Response(status_code=304, headers=headers)
    picture = gallery.thumbnail(path)
    if picture is None:
        raise HTTPException(status_code=422, detail="this image cannot be opened")
    return Response(picture, media_type="image/jpeg", headers=headers)


def due_datasets(session, cfg, now: datetime.datetime) -> list[str]:
    """Names of repo-backed datasets that should get a sync job queued now.

    Nothing is due when sync is disabled, and neither is a dataset whose sync
    would be refused (diverged, unlinked, pinned to a commit): it waits for a
    human, and re-enqueueing would only queue jobs that fail. Otherwise a dataset
    is due when its pending count is >= cfg.sync_max_pending, or its oldest
    pending row is older than cfg.sync_debounce_seconds -- but only if its last
    sync job is long enough ago, see _sync_pause. Plain function, no thread
    involved, so a test can inject `now` instead of sleeping.
    """
    if not cfg.sync_enabled:
        return []
    cat, _err = load_catalog_safe(cfg.catalog_path)
    debounce = datetime.timedelta(seconds=cfg.sync_debounce_seconds)
    due = []
    for entry in cat.datasets:
        if not entry.repo:
            continue
        files, oldest = session.execute(
            select(func.count(PendingChange.path.distinct()), func.min(PendingChange.created_at))
            .where(PendingChange.dataset == entry.name)).one()
        if not files:
            continue
        try:
            ds_dir = safe_dataset_path(cfg.datasets_root, entry.name)
        except ValueError:
            continue
        if refusal(entry, ds_dir):
            continue
        pause, last = _sync_pause(session, entry.name, debounce)
        if last is not None and now - last < pause:
            continue
        if files >= cfg.sync_max_pending or now - oldest > debounce:
            due.append(entry.name)
    return due


def _sync_pause(session, dataset: str, debounce: datetime.timedelta):
    """How long to wait after the last sync job, and when that was.

    A failure usually repeats: a token without write access, a network outage.
    The pause doubles with each failure in a row, so that it does not fill the
    job list with one more job a minute.
    """
    jobs = session.execute(
        select(Job.status, Job.created_at).where(Job.dataset == dataset, Job.type == "sync")
        .order_by(Job.id.desc()).limit(12)).all()
    failures = next((i for i, j in enumerate(jobs) if j.status != "error"), len(jobs))
    pause = debounce * 2 ** max(failures - 1, 0)
    return min(pause, max(SYNC_BACKOFF_MAX, debounce)), jobs[0].created_at if jobs else None


def _unfinished_job(session, dataset: str, *types: str) -> Job | None:
    return session.execute(
        select(Job).where(Job.dataset == dataset, Job.type.in_(types),
                          Job.status.in_(("queued", "running")))
    ).scalars().first()


def _scan_lock_key(dataset: str) -> int:
    """A stable signed 64-bit advisory-lock key for a dataset name."""
    return int.from_bytes(
        hashlib.blake2b(dataset.encode(), digest_size=8).digest(),
        "big", signed=True)


def _lock_scans(session, dataset: str) -> None:
    session.execute(sa_text("SELECT pg_advisory_xact_lock(:key)"),
                    {"key": _scan_lock_key(dataset)})


def _ensure_scanned(session, dataset: str, ds_dir: Path) -> None:
    """Scan on first use. Boot no longer knows which dataset to scan.

    FastAPI runs non-async endpoints on a threadpool, so several requests for a
    never-scanned dataset arrive concurrently on independent sessions. Without
    serialisation they all see an empty table, all call scan(), and the losers
    die on the images primary key with a UniqueViolation.

    A transaction-scoped Postgres advisory lock keyed on the dataset name fixes
    that: exactly one caller scans, and the others block until it commits (the
    lock is released by that commit) and then re-check and find the rows. The
    alternative -- catching IntegrityError and retrying -- would leave the
    losers on an exception path with a rolled-back session; here they simply
    return, having seen the scanned rows, which is what the caller needs.
    """
    if session.query(Image).filter(Image.dataset == dataset).first() is not None:
        return
    _lock_scans(session, dataset)
    # Re-check under the lock: a concurrent caller may have scanned while we
    # waited. READ COMMITTED gives this statement a fresh snapshot.
    if session.query(Image).filter(Image.dataset == dataset).first() is not None:
        return
    scan(session, dataset, ds_dir)


def _migrate_to_head() -> None:
    """Bring the database schema to head.

    Four cases, because a database built by ``create_all`` carries no
    ``alembic_version`` and so cannot say for itself how far along it is:

    * already under Alembic  -> upgrade from wherever it is.
    * ``images.dataset`` present -> ``create_all`` against the current models
      (the test suite does this); the schema is already at head, so stamp it.
    * ``users`` but no ``images.dataset`` -> a legacy single-dataset install,
      built by the ``create_all`` that used to run at boot. It is at 0001, so
      stamp it there and let 0002 run and backfill.
    * nothing at all -> upgrade from scratch.
    """
    from alembic import command
    from alembic.config import Config as AlembicConfig
    cfg = get_config()
    acfg = AlembicConfig(str(Path(__file__).resolve().parent.parent / "alembic.ini"))
    acfg.set_main_option("sqlalchemy.url", cfg.db_url)
    # 0002 reads the backfill dataset name from the environment, because a
    # migration has no access to the Config object. Hand it the configured
    # value -- setdefault, so an explicitly-set env var still wins, which is
    # the same precedence load_config applies.
    os.environ.setdefault("PLT_MIGRATE_DEFAULT_DATASET", cfg.migrate_default_dataset)
    insp = sa_inspect(get_engine())
    tables = set(insp.get_table_names())
    columns = ({c["name"] for c in insp.get_columns("images")}
               if "images" in tables else set())
    if "alembic_version" in tables:
        command.upgrade(acfg, "head")
    elif "dataset" in columns:
        command.stamp(acfg, "head")
    elif "users" in tables:
        command.stamp(acfg, "0001_baseline")
        command.upgrade(acfg, "head")
    else:
        command.upgrade(acfg, "head")


def _setup_logging() -> None:
    """Send everything to stderr, which is the container's log. To be called
    after the migrations, whose own configuration replaces the root handler."""
    logging.basicConfig(level=logging.INFO, force=True,
                        format="%(asctime)s %(levelname)s [%(name)s] %(message)s")
    # It logs the full address of every request, and those of downloads are signed.
    logging.getLogger("httpx").setLevel(logging.WARNING)


def _leased_image(session, dataset: str, ds_dir: Path, user_id: int, take) -> Image | None:
    """The image that `take` leases to the user, passing over any without a file."""
    while (stem := take()) is not None:
        img = _image_row(session, dataset, stem)
        if image_path(ds_dir, img.shard, stem).exists():
            return img
        # Removed from the dataset by hand. A scan would take it out of the
        # queue; nobody should have to look at an empty screen until then.
        # Unless it was only taken ahead, and somebody has dropped it since and
        # is just bringing it back: hence the lock and the second look.
        leasing.lock_image(session, dataset, stem)
        img.deleted = not image_path(ds_dir, img.shard, stem).exists()
        session.execute(update(Lease).where(
            Lease.dataset == dataset, Lease.stem == stem, Lease.user_id == user_id,
            Lease.released_at.is_(None)).values(released_at=now_utc()))
        session.commit()
    return None


def _payload(session, ds_dir: Path, img: Image, lease: Lease) -> dict:
    """What the user of this lease gets to see. For a second look that is the image
    as the first person got it, and nothing in here may tell the difference."""
    before = None
    if lease.check_id is not None:
        before = session.get(Review, session.get(Check, lease.check_id).review_id).before
    return {**label_payload(ds_dir, img, before), "lease_id": lease.id}


def _lease_payload(session, cfg, body: LeaseReq | SubmitReq, *, resume=False):
    """Lease an image of the queue in `body` and describe it, together with the
    one after it. None if the queue has none left.

    With `resume` an image the user already has open comes first: after a page
    reload they would otherwise wait for their own lease to expire. Not after a
    submit, or two tabs of one user would be handed the same image.
    """
    ds_dir = safe_dataset_path(cfg.datasets_root, body.dataset)

    def take():
        args = (session, body.dataset, body.task, body.user_id, now_utc(), cfg.lease_timeout)
        return (resume and leasing.resume(*args)) or leasing.acquire(*args, body.order)

    while (img := _leased_image(session, body.dataset, ds_dir, body.user_id, take)) is not None:
        lease = session.scalars(select(Lease).where(
            Lease.dataset == body.dataset, Lease.stem == img.stem, Lease.user_id == body.user_id,
            Lease.released_at.is_(None))).one_or_none()
        if lease is not None:       # a second look can be over already
            return {**_payload(session, ds_dir, img, lease),
                    "ahead": _ahead_payload(session, cfg, body)}
    return None


def _ahead_payload(session, cfg, body: LeaseReq | SubmitReq | UndoReq) -> dict | None:
    """Lease the image after the one just handed out, for the browser to fetch.

    That only saves time. If it fails, what was saved and handed out before must
    not look failed, so call this last and never let it raise.
    """
    try:
        ds_dir = safe_dataset_path(cfg.datasets_root, body.dataset)
        img = _leased_image(
            session, body.dataset, ds_dir, body.user_id,
            lambda: leasing.acquire_ahead(session, body.dataset, body.task, body.user_id,
                                          now_utc(), cfg.lease_timeout, body.order))
        if img is None:
            return None
        width, height = image_dims(image_path(ds_dir, img.shard, img.stem))
        return {"stem": img.stem, "width": width, "height": height}
    except Exception:
        log.exception("no image ahead in %s", body.dataset)
        return None


def create_app() -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI):
        _migrate_to_head()
        _setup_logging()
        cfg = get_config()
        stop = threading.Event()

        def _sweeper():
            from app import deps
            while not stop.wait(cfg.heartbeat_interval):
                try:
                    deps.get_engine()
                    s = deps._session_factory()
                    try:
                        leasing.sweep_expired(s, now_utc())
                    finally:
                        s.close()
                except Exception:
                    log.exception("the lease sweeper failed")

        thread = threading.Thread(target=_sweeper, daemon=True)
        thread.start()

        from app import deps as d
        threads = [threading.Thread(target=jobs_mod.worker_loop, daemon=True,
                                    args=(d._session_factory, cfg, lane, stop))
                   for lane in ("compute", "transfer")]
        for t in threads:
            t.start()

        fswriter.set_change_sink(
            lambda dd, path, op: changes.record(change_session, cfg.catalog_path,
                                                dd, path, op))

        def _scheduler():
            from app import deps as d
            while not stop.wait(5.0):
                try:
                    s = d._session_factory()
                    try:
                        for name in due_datasets(s, cfg, now_utc()):
                            if _unfinished_job(s, name, "sync", "resolve", "download"):
                                continue
                            s.add(Job(dataset=name, type="sync", params={}, status="queued"))
                            s.commit()
                    finally:
                        s.close()
                except Exception:
                    log.exception("the sync scheduler failed; it runs again in a moment")

        scheduler_thread = threading.Thread(target=_scheduler, daemon=True)
        scheduler_thread.start()

        yield
        stop.set()
        fswriter.set_change_sink(None)

    app = FastAPI(title="Pose Labeler", lifespan=lifespan)

    @app.exception_handler(DataError)
    def value_out_of_range(request, exc):
        # An id beyond the column's range, or a NUL character in a name. Such a
        # row cannot exist; the request is wrong, not the server.
        return JSONResponse(status_code=400, content={"detail": "a value is out of range"})

    @app.get("/api/health")
    def health():
        return {"status": "ok"}

    def _enrich_dataset_row(row: dict, cfg, session) -> dict:
        name, repo = row["name"], bool(row["repo"])
        # While the catalog cannot be read, no dataset seems to have a repo.
        pending = changes.pending_count(session, name) if repo or "catalog_error" in row else 0
        row.update(pending_changes=pending, diverged=False, unlinked=False,
                   sync_enabled=cfg.sync_enabled, last_sync=None)
        if row["local"]:
            path = safe_dataset_path(cfg.datasets_root, name)
            row["diverged"] = is_diverged(path)
            row["unlinked"] = repo and datasets_mgr.is_unlinked(path, pending)
        last = session.execute(
            select(Job).where(Job.dataset == name, Job.type.in_(("sync", "resolve")))
            .order_by(Job.id.desc()).limit(1)).scalars().first()
        if last is not None:
            row["last_sync"] = {"status": last.status, "message": last.message,
                                "at": last.updated_at.isoformat()}
        return row

    @app.get("/api/datasets")
    def datasets_list(session=Depends(get_session)):
        from app.hf.client import token_from_env
        cfg = get_config()
        cat, err = load_catalog_safe(cfg.catalog_path)
        rows = datasets_mgr.list_status(cfg.datasets_root, cat,
                                        token_present=token_from_env() is not None)
        for row in rows:
            if err:
                row["catalog_error"] = err
            _enrich_dataset_row(row, cfg, session)
        return rows

    @app.get("/api/datasets/{name}")
    def dataset_get(name: str, session=Depends(get_session)):
        from app.hf.client import token_from_env
        cfg = get_config()
        cat, err = load_catalog_safe(cfg.catalog_path)
        for row in datasets_mgr.list_status(cfg.datasets_root, cat,
                                            token_present=token_from_env() is not None):
            if row["name"] == name:
                if err:
                    row["catalog_error"] = err
                _enrich_dataset_row(row, cfg, session)
                return row
        raise HTTPException(status_code=404, detail="unknown dataset")

    def _repo_dataset(name: str) -> tuple[DatasetEntry, Path]:
        """The catalog entry and the folder of a dataset that has a repo."""
        cfg = get_config()
        try:
            path = safe_dataset_path(cfg.datasets_root, name)
        except ValueError:
            raise HTTPException(status_code=400, detail="bad dataset name")
        cat, err = load_catalog_safe(cfg.catalog_path)
        if err:
            raise HTTPException(status_code=409, detail=f"The catalog cannot be read. {err}")
        entry = next((d for d in cat.datasets if d.name == name), None)
        if entry is None:
            raise HTTPException(status_code=404, detail="This dataset is not in the catalog.")
        if not entry.repo:
            raise HTTPException(status_code=400,
                                detail="This dataset is local-only: it has no repository.")
        return entry, path

    def _start_transfer(session, name: str, kind: str, refused: str | None) -> dict:
        if refused:
            raise HTTPException(status_code=409, detail=refused)
        # One at a time: each of these moves the dataset to another revision.
        other = _unfinished_job(session, name, "download", "sync", "resolve")
        if other is not None:
            raise HTTPException(status_code=409,
                                detail=f"A {other.type} of this dataset is already {other.status}.")
        job = Job(dataset=name, type=kind, params={}, status="queued")
        session.add(job); session.commit()
        return {"job_id": job.id}

    @app.post("/api/datasets/{name}/download")
    def dataset_download(name: str, session=Depends(get_session)):
        _entry, path = _repo_dataset(name)
        if path.is_dir() and datasets_mgr.is_ready(path):
            raise HTTPException(status_code=409, detail="This dataset is already downloaded.")
        return _start_transfer(session, name, "download", overwrites_work(session, path))

    @app.post("/api/datasets/{name}/sync")
    def dataset_sync(name: str, session=Depends(get_session)):
        entry, path = _repo_dataset(name)
        if not get_config().sync_enabled:
            raise HTTPException(status_code=400, detail="Syncing is turned off on this server.")
        return _start_transfer(session, name, "sync", refusal(entry, path))

    @app.post("/api/datasets/{name}/resolve")
    def dataset_resolve(name: str, session=Depends(get_session)):
        _entry, path = _repo_dataset(name)
        return _start_transfer(session, name, "resolve", nothing_to_resolve(session, path))

    @app.get("/api/datasets/{name}/pending")
    def dataset_pending(name: str, session=Depends(get_session)):
        cfg = get_config()
        cat, _ = load_catalog_safe(cfg.catalog_path)
        in_catalog = any(d.name == name for d in cat.datasets)
        if not in_catalog and name not in datasets_mgr.discover(cfg.datasets_root):
            raise HTTPException(status_code=404, detail="unknown dataset")
        now = now_utc()
        out = []
        for r in changes.pending_rows(session, name):
            created = r.created_at
            if created.tzinfo is None:
                created = created.replace(tzinfo=datetime.timezone.utc)
            out.append({"path": r.path, "op": r.op,
                       "age_seconds": (now - created).total_seconds()})
        # "count" means distinct FILES, matching changes.pending_count (the
        # row badge). "changes" still lists every recorded event -- edit one
        # label three times and this list keeps all three, but count is 1.
        distinct_paths = len({c["path"] for c in out})
        return {"count": distinct_paths, "changes": out}

    @app.post("/api/models/{name}/download")
    def model_download(name: str, session=Depends(get_session)):
        cfg = get_config()
        cat, _ = load_catalog_safe(cfg.catalog_path)
        entry = next((m for m in cat.models if m.name == name), None)
        if entry is None:
            raise HTTPException(status_code=404, detail="unknown model")
        if not entry.repo or not entry.file:
            raise HTTPException(status_code=400, detail="model has no repo or file")
        running = session.execute(
            select(Job).where(Job.type == "model_download",
                              Job.status.in_(("queued", "running")),
                              Job.params["model"].astext == name)
        ).scalars().first()
        if running is not None:
            raise HTTPException(status_code=409, detail="This model is already being downloaded.")
        job = Job(dataset="", type="model_download", params={"model": name},
                  status="queued")
        session.add(job); session.commit()
        return {"job_id": job.id}

    @app.post("/api/datasets")
    def dataset_add(body: _AddDatasetReq):
        cfg = get_config()
        name, repo = body.name.strip(), strip_hub_url(body.repo)
        if len(name) > datasets_mgr.NAME_MAX:
            raise HTTPException(status_code=400, detail="This name is too long: "
                                f"{datasets_mgr.NAME_MAX} characters at most.")
        try:
            safe_dataset_path(cfg.datasets_root, name)
        except ValueError:
            raise HTTPException(status_code=400, detail="This name cannot be used as a folder name.")
        if repo is not None and not is_repo_id(repo):
            raise HTTPException(status_code=400, detail="This is not a HuggingFace dataset. Enter "
                                "owner/name, or paste the address of its page.")
        try:
            add_dataset(cfg.catalog_path,
                       DatasetEntry(name=name, repo=repo,
                                    revision=body.revision.strip() or "main"))
        except CatalogError as e:
            raise HTTPException(status_code=409, detail=str(e))
        return {"ok": True}

    @app.post("/api/scan")
    def run_scan(dataset: str, session=Depends(get_session)):
        ds_dir = _dataset_dir(dataset)
        _lock_scans(session, dataset)
        return scan(session, dataset, ds_dir)

    @app.post("/api/login")
    def login(body: LoginReq, session=Depends(get_session)):
        user = users.get_or_create_user(session, body.username)
        return {"user_id": user.id, "username": user.username}

    @app.post("/api/lease")
    def lease(body: LeaseReq, session=Depends(get_session)):
        ds_dir = _dataset_dir(body.dataset)
        _require_user(session, body.user_id)
        _ensure_scanned(session, body.dataset, ds_dir)
        payload = _lease_payload(session, get_config(), body, resume=True)
        return payload or {"stem": None, "held": leasing.held_by_others(
            session, body.dataset, body.task, body.user_id)}

    @app.post("/api/open")
    def open_image(body: OpenReq, session=Depends(get_session)):
        ds_dir = _dataset_dir(body.dataset)
        _require_user(session, body.user_id)
        _ensure_scanned(session, body.dataset, ds_dir)
        _image_row(session, body.dataset, body.stem)
        with _explained():
            img, lease_id = actions.open_image(session, body.dataset, ds_dir, body.stem,
                                               body.user_id, now_utc(), get_config().lease_timeout)
        return {**label_payload(ds_dir, img), "lease_id": lease_id}

    @app.post("/api/heartbeat")
    def heartbeat(body: HeartbeatReq, session=Depends(get_session)):
        ok = leasing.heartbeat(session, body.lease_id, now_utc(), get_config().lease_timeout)
        return {"ok": ok}

    @app.post("/api/submit")
    def submit(body: SubmitReq, session=Depends(get_session)):
        cfg = get_config()
        ds_dir = _dataset_dir(body.dataset)
        _require_user(session, body.user_id)
        if body.action in ("edit", "replace") and body.instances is None:
            raise HTTPException(status_code=422, detail=f"{body.action} needs instances")
        if not fswriter.is_valid_stem(body.stem):
            raise HTTPException(status_code=400, detail="bad stem")
        with _explained():
            actions.apply_action(
                session, body.dataset, ds_dir, body.stem, body.task or leasing.OPEN,
                body.user_id, body.action,
                body.instances and [i.model_dump() for i in body.instances],
                now_utc(), body.comment, body.version)
        if body.task is None:
            return {"next": None}
        # The work is saved. Whatever happens from here on, the answer has to
        # say so, or the user does it again.
        try:
            payload = _lease_payload(session, cfg, body)
            if payload:
                return {"next": payload}
            return {"next": None, "held": leasing.held_by_others(
                session, body.dataset, body.task, body.user_id)}
        except Exception:
            log.exception("no next image after a submit to %s", body.dataset)
            return {"next": None, "held": 0}

    @app.post("/api/undo")
    def undo(body: UndoReq, session=Depends(get_session)):
        ds_dir = _dataset_dir(body.dataset)
        _require_user(session, body.user_id)
        try:
            with _explained():
                img, lease_id, action = actions.undo_last(
                    session, body.dataset, ds_dir, body.task or leasing.OPEN, body.user_id,
                    body.lease_id, now_utc(), get_config().lease_timeout)
        except actions.NothingToUndo:
            raise HTTPException(status_code=404, detail="nothing to undo")
        payload = {**_payload(session, ds_dir, img, session.get(Lease, lease_id)), "undone": action}
        if body.task is not None:
            payload["ahead"] = _ahead_payload(session, get_config(), body)
        return payload

    @app.post("/api/release")
    def release(body: ReleaseReq, session=Depends(get_session)):
        return {"ok": leasing.release(session, body.lease_id, now_utc())}

    @app.get("/api/images")
    def images_list(dataset: str, status: gallery.Status = "", user_id: int | None = None,
                    action: Action | None = None, q: str = "", sort: gallery.Sort = "name",
                    offset: Annotated[int, Query(ge=0)] = 0,
                    limit: Annotated[int, Query(ge=1, le=200)] = 60,
                    session=Depends(get_session)):
        ds_dir = _dataset_dir(dataset)
        _ensure_scanned(session, dataset, ds_dir)
        return gallery.page(session, ds_dir, dataset, now_utc(), status=status, user_id=user_id,
                            action=action, q=q, sort=sort, offset=offset, limit=limit)

    @app.get("/api/reviewers")
    def reviewers_list(dataset: str, session=Depends(get_session)):
        _dataset_dir(dataset)
        return gallery.reviewers(session, dataset)

    @app.get("/api/quality")
    def get_quality(dataset: str, session=Depends(get_session)):
        _dataset_dir(dataset)
        return quality.overview(session, dataset)

    @app.post("/api/quality")
    def set_quality(body: ShareReq, session=Depends(get_session)):
        _dataset_dir(body.dataset)
        quality.set_share(session, body.dataset, body.share)
        return {"ok": True}

    @app.get("/api/checks")
    def checks_list(dataset: str, status: quality.Finished = "disputed",
                    offset: Annotated[int, Query(ge=0)] = 0,
                    limit: Annotated[int, Query(ge=1, le=200)] = 200,
                    session=Depends(get_session)):
        _dataset_dir(dataset)
        return quality.answered(session, dataset, status, offset, limit)

    def _answered_check(session, check_id: int) -> tuple[Check, Path]:
        """Nobody hears of a check before it has its answer."""
        check = session.get(Check, check_id)
        if check is None or check.answer_id is None:
            raise HTTPException(status_code=404, detail="unknown check")
        return check, _dataset_dir(check.dataset)

    @app.get("/api/checks/{check_id}")
    def check_get(check_id: int, session=Depends(get_session)):
        check, ds_dir = _answered_check(session, check_id)
        return quality.info(session, ds_dir, check)

    @app.post("/api/checks/{check_id}/settle")
    def check_settle(check_id: int, body: SettleReq, session=Depends(get_session)):
        _require_user(session, body.user_id)
        check, ds_dir = _answered_check(session, check_id)
        with _explained():
            actions.settle(session, ds_dir, check.id, body.user_id, body.choice, now_utc())
        return {"ok": True}

    @app.get("/api/thumb/{stem}")
    async def get_thumb(request: Request, stem: str, dataset: str, session=Depends(get_session)):
        return await get_running_loop().run_in_executor(
            _thumb_threads, _thumb_response, request, session, dataset, stem)

    @app.get("/api/image/{stem}")
    def get_image(request: Request, stem: str, dataset: str, session=Depends(get_session)):
        path = image_path(_dataset_dir(dataset), _shard_for(session, dataset, stem), stem)
        session.commit()        # frees the connection while the file is sent
        return _image_response(request, path)

    @app.get("/api/label/{stem}")
    def get_label(stem: str, dataset: str, session=Depends(get_session)):
        return label_payload(_dataset_dir(dataset), _image_row(session, dataset, stem))

    @app.get("/api/models")
    def models_list():
        return list_models(get_config().models_root)

    @app.get("/api/pred/{stem}")
    def get_pred(stem: str, dataset: str, model: str, session=Depends(get_session)):
        if not fswriter.is_valid_stem(stem):
            raise HTTPException(status_code=400, detail="bad stem")
        cfg = get_config()
        ds_dir = _dataset_dir(dataset)
        try:
            model_path = safe_model_path(cfg.models_root, model)
        except ValueError:
            raise HTTPException(status_code=400, detail="bad model path")
        if not model_path.is_file():
            raise HTTPException(status_code=404, detail=f"there is no model {model!r} on the server")
        img = image_path(ds_dir, _shard_for(session, dataset, stem), stem)
        if not img.exists():
            raise HTTPException(status_code=404, detail="image not found")
        # A model file is replaced under the same name after every training, and a
        # picture can be replaced, too.
        versions = f"{inference.file_version(model_path)}@{inference.file_version(img)}"
        key = {"dataset": dataset, "stem": stem, "model_key": f"{model}@{versions}"}
        cached = session.get(PredCache, key)
        if cached:
            return cached.preds["instances"]
        session.commit()        # frees the connection while the model works
        try:
            m = inference.load_model(str(model_path))
            instances = inference.pred_to_instances(inference.run_pred(m, str(img)))
        except inference.ModelError as e:
            log.warning("prediction refused: %s", e, exc_info=True)
            raise HTTPException(status_code=422, detail=str(e))
        except Exception:
            log.exception("prediction failed for %s/%s with %s", dataset, stem, model)
            raise HTTPException(status_code=500, detail="the model failed on this image")
        # Two people opening one image ask for the same row at the same time.
        session.execute(pg_insert(PredCache).values(**key, preds={"instances": instances})
                        .on_conflict_do_nothing())
        session.commit()
        return instances

    @app.get("/api/stats")
    def get_stats(dataset: str, task: Task, session=Depends(get_session)):
        if task not in leasing.TASKS:
            raise HTTPException(status_code=400, detail="unknown task")
        ds_dir = _dataset_dir(dataset)
        _ensure_scanned(session, dataset, ds_dir)
        return leasing.task_stats(session, dataset, task)

    @app.get("/api/trash")
    def trash_list(dataset: str):
        return {"stems": fswriter.list_trash(_dataset_dir(dataset))}

    @app.get("/api/trash/image/{stem}")
    def trash_image(request: Request, stem: str, dataset: str, session=Depends(get_session)):
        ds_dir = _dataset_dir(dataset)
        return _image_response(request, trash_image_path(
            ds_dir, _trash_shard_for(session, ds_dir, dataset, stem), stem))

    @app.post("/api/trash/restore")
    def trash_restore(body: StemReq, session=Depends(get_session)):
        ds_dir = _dataset_dir(body.dataset)
        _trash_shard_for(session, ds_dir, body.dataset, body.stem)
        with _explained():
            return {"ok": actions.restore_image(session, body.dataset, ds_dir, body.stem)}

    @app.post("/api/trash/purge")
    def trash_purge(body: PurgeReq, session=Depends(get_session)):
        ds_dir = _dataset_dir(body.dataset)
        if body.stem is None:
            return {"purged": fswriter.purge_trash(ds_dir)}
        shard = _trash_shard_for(session, ds_dir, body.dataset, body.stem)
        return {"purged": fswriter.purge_trash(ds_dir, shard=shard, stem=body.stem)}

    @app.post("/api/jobs")
    def start_job(body: JobReq, session=Depends(get_session)):
        if body.type not in jobs_mod.COMPUTE_TYPES:
            raise HTTPException(status_code=400, detail="bad job type")
        ds_dir = _dataset_dir(body.dataset)
        try:
            params = jobs_mod.check_params(get_config(), body.type, body.params)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        # The oracle writes its reasons into the image rows, so they have to exist.
        _ensure_scanned(session, body.dataset, ds_dir)
        try:
            job = jobs_mod.enqueue(session, body.dataset, body.type, params)
        except jobs_mod.JobConflict as e:
            raise HTTPException(status_code=409, detail=str(e))
        return {"id": job.id, "status": job.status}

    @app.get("/api/jobs/{job_id}")
    def job_status(job_id: int, session=Depends(get_session)):
        job = session.get(Job, job_id)
        if not job:
            raise HTTPException(status_code=404, detail="unknown job")
        return jobs_mod.job_info(job)

    @app.get("/api/jobs")
    def jobs_list(session=Depends(get_session)):
        return [jobs_mod.job_info(j) for j in jobs_mod.recent_jobs(session)]

    @app.post("/api/jobs/{job_id}/cancel")
    def job_cancel(job_id: int, session=Depends(get_session)):
        try:
            return {"ok": True, "message": jobs_mod.cancel(session, job_id)}
        except LookupError:
            raise HTTPException(status_code=404, detail="unknown job")
        except jobs_mod.JobConflict as e:
            raise HTTPException(status_code=409, detail=str(e))

    @app.post("/api/dedup/next")
    def dedup_next(body: DedupNextReq, session=Depends(get_session)):
        ds_dir = _dataset_dir(body.dataset)
        _require_user(session, body.user_id)
        # The UI can reach dedup review without ever calling /api/lease or
        # /api/stats, and the image endpoints now resolve the shard from the
        # Image row. Scan here too, or the keeper and the duplicate both 404.
        _ensure_scanned(session, body.dataset, ds_dir)
        return dedup_queue.next_pair(session, ds_dir, body.dataset, body.user_id,
                                     now_utc(), get_config().lease_timeout)

    @app.post("/api/dedup/resolve")
    def dedup_resolve(body: DedupResolveReq, session=Depends(get_session)):
        _require_user(session, body.user_id)
        pair = session.get(DedupPair, body.pair_id)
        if not pair:
            raise HTTPException(status_code=404, detail="unknown pair")
        ds_dir = _dataset_dir(pair.dataset)
        _ensure_scanned(session, pair.dataset, ds_dir)
        try:
            deleted = dedup_queue.resolve(session, ds_dir, pair, body.user_id, body.action,
                                          now_utc())
        except dedup_queue.PairConflict as e:
            raise HTTPException(status_code=409, detail=str(e))
        return {"ok": True, "deleted": deleted}

    @app.post("/api/dedup/release")
    def dedup_release(body: DedupReleaseReq, session=Depends(get_session)):
        return {"ok": dedup_queue.release(session, body.pair_id, body.user_id)}

    return app


app = create_app()
