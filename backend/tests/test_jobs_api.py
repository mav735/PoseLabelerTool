import asyncio
import os
import httpx
import pytest
from PIL import Image as PILImage
import app.deps as deps
from app.config import Config
from app.db import make_engine
from app.main import create_app
from app.models import Base, Image, Job, create_all

TEST_DB = os.environ.get("TEST_DATABASE_URL", "postgresql+psycopg://plt:plt@localhost:6666/plt_test")

DATASET = "jobs-ds"


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def client(tmp_path, monkeypatch):
    images = tmp_path / "datasets" / DATASET / "images"
    images.mkdir(parents=True)
    PILImage.new("RGB", (32, 32)).save(images / "100.jpg")
    (tmp_path / "models").mkdir()
    (tmp_path / "models" / "m.pt").write_bytes(b"fake")
    monkeypatch.setattr(deps, "_config", Config(
        datasets_root=tmp_path / "datasets", models_root=tmp_path / "models", db_url=TEST_DB,
        oracle_threshold=0.45, dedup_thresh=5.5, dedup_hash=16))
    monkeypatch.setattr(deps, "_engine", None)
    monkeypatch.setattr(deps, "_session_factory", None)
    Base.metadata.drop_all(make_engine(TEST_DB))
    create_all(deps.get_engine())
    # No lifespan runs under ASGITransport, so no worker takes these jobs.
    yield httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app()), base_url="http://t")
    Base.metadata.drop_all(make_engine(TEST_DB))


async def _start(c, kind="oracle", **params):
    if kind == "oracle":
        params = {"model": "m.pt", **params}
    return await c.post("/api/jobs", json={"dataset": DATASET, "type": kind, "params": params})


def _add(**values):
    s = deps._session_factory()
    try:
        job = Job(**{"dataset": DATASET, "type": "oracle", "params": {}, **values})
        s.add(job)
        s.commit()
        return job.id
    finally:
        s.close()


@pytest.mark.anyio
@pytest.mark.parametrize("kind, params, word", [
    ("oracle", {"threshold": 0}, "threshold"),
    ("oracle", {"threshold": -1}, "threshold"),
    ("oracle", {"threshold": "0,3"}, "threshold"),
    ("oracle", {"threshold": [1]}, "threshold"),
    ("oracle", {"mode": "x"}, "mode"),
    ("oracle", {"mode": {}}, "mode"),
    ("oracle", {"model": ""}, "model"),
    ("oracle", {"model": 5}, "model"),
    ("oracle", {"model": "gone.pt"}, "gone.pt"),
    ("oracle", {"model": "../m.pt"}, "model"),
    ("oracle", {"model": "m\0.pt"}, "m"),
    ("dedup", {"thresh": 0}, "thresh"),
    ("dedup", {"hash": 100000}, "hash"),
    ("dedup", {"pool": "nope"}, "pool"),
    ("sync", {}, "job type"),
])
async def test_bad_parameters_are_explained(client, kind, params, word):
    async with client as c:
        r = await _start(c, kind, **params)
        assert r.status_code == 400
        assert word in r.json()["detail"]
        assert (await c.get("/api/jobs")).json() == []


@pytest.mark.anyio
async def test_the_configured_defaults_are_filled_in(client):
    async with client as c:
        await _start(c, "oracle")
        await _start(c, "dedup")
    s = deps._session_factory()
    try:
        params = {j.type: j.params for j in s.query(Job)}
        rows = s.query(Image).count()
    finally:
        s.close()
    assert params == {"oracle": {"model": "m.pt", "mode": "a", "threshold": 0.45},
                      "dedup": {"pool": "all", "thresh": 5.5, "hash": 16}}
    assert rows == 1            # scanned, so there are rows for the reasons


@pytest.mark.anyio
async def test_one_job_of_a_type_at_a_time(client):
    async with client as c:
        await c.post("/api/scan", params={"dataset": DATASET})      # or they queue up there
        answers = await asyncio.gather(*(_start(c) for _ in range(12)))
        assert sorted(r.status_code for r in answers) == [200] + [409] * 11
        refused = next(r for r in answers if r.status_code == 409)
        assert "already" in refused.json()["detail"]
        assert (await _start(c, "dedup")).status_code == 200        # another type is fine
        [job] = [j for j in (await c.get("/api/jobs")).json() if j["type"] == "oracle"]
        assert (await c.post(f"/api/jobs/{job['id']}/cancel")).json()["ok"] is True
        assert (await _start(c)).status_code == 200


@pytest.mark.anyio
async def test_cancel(client):
    async with client as c:
        for status in ("queued", "running", "canceled"):
            job_id = _add(status=status)
            assert (await c.post(f"/api/jobs/{job_id}/cancel")).json()["ok"] is True
            assert (await c.get(f"/api/jobs/{job_id}")).json()["status"] == "canceled"
        for status in ("done", "error"):
            r = await c.post(f"/api/jobs/{_add(status=status)}/cancel")
            assert (r.status_code, r.json()["detail"]) == (409, "this job has already finished")
        assert (await c.post("/api/jobs/9999/cancel")).status_code == 404


@pytest.mark.anyio
async def test_canceling_a_running_transfer_says_what_to_expect(client):
    async with client as c:
        queued = await c.post(f"/api/jobs/{_add(type='sync', status='queued')}/cancel")
        assert queued.json()["message"] == "canceled"
        running = await c.post(f"/api/jobs/{_add(type='sync', status='running')}/cancel")
        assert "safe point" in running.json()["message"]


@pytest.mark.anyio
async def test_the_list_shows_unfinished_jobs_first(client):
    async with client as c:
        running = _add(type="download", status="running", message="m", result={"a": 1})
        queued = _add(type="dedup", status="queued")
        done = [_add(status="error") for _ in range(25)]
        jobs = (await c.get("/api/jobs")).json()
        assert [j["id"] for j in jobs] == [queued, running] + done[:6:-1]
        assert jobs[1] == (await c.get(f"/api/jobs/{running}")).json()
        assert jobs[1] == {"id": running, "dataset": DATASET, "type": "download",
                           "status": "running", "processed": 0, "total": 0, "message": "m",
                           "result": {"a": 1}, "meta": {}}


@pytest.mark.anyio
async def test_absurd_ids_and_names_are_the_callers_mistake(client):
    async with client as c:
        for n in (2**31, 2**63, 10**30):
            assert (await c.get(f"/api/jobs/{n}")).status_code in (400, 404)
            assert (await c.post(f"/api/jobs/{n}/cancel")).status_code in (400, 404)
        r = await c.post("/api/jobs", json={"dataset": "a\0b", "type": "dedup", "params": {}})
        assert r.status_code in (400, 404)
