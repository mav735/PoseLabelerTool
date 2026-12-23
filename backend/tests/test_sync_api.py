import datetime
import os
import httpx
import pytest
import app.deps as deps
from app.config import Config
from app.db import make_engine
from app.models import Base, Job, create_all
from app.main import create_app
from app.sync_state import mark_diverged, write_sync

TEST_DB = os.environ.get("TEST_DATABASE_URL",
                         "postgresql+psycopg://plt:plt@localhost:6666/plt_test")


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture()
def datasets_root(tmp_path):
    root = tmp_path / "datasets"
    root.mkdir()
    return root


@pytest.fixture()
async def client(tmp_path, datasets_root, monkeypatch):
    models_root = tmp_path / "models"
    models_root.mkdir()
    cfg = Config(datasets_root=datasets_root, models_root=models_root, db_url=TEST_DB,
                catalog_path=tmp_path / "datasets.yaml")
    monkeypatch.setattr(deps, "_config", cfg)
    monkeypatch.setattr(deps, "_engine", None)
    monkeypatch.setattr(deps, "_session_factory", None)
    Base.metadata.drop_all(make_engine(TEST_DB))
    create_all(deps.get_engine())
    app = create_app()
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://t") as c:
        yield c
    Base.metadata.drop_all(make_engine(TEST_DB))


@pytest.fixture()
def catalog_path(tmp_path):
    return tmp_path / "datasets.yaml"


@pytest.fixture()
def synced(catalog_path, datasets_root):
    """A dataset with a repo, downloaded and complete."""
    catalog_path.write_text("datasets:\n  - name: ds\n    repo: a/b\nmodels: []\n")
    ds = datasets_root / "ds"
    (ds / "images").mkdir(parents=True)
    (ds / "images" / "1.jpg").write_bytes(b"x")
    write_sync(ds, revision="abc", completed=True)
    return ds


async def _row(client):
    listed = [r for r in (await client.get("/api/datasets")).json() if r["name"] == "ds"][0]
    single = (await client.get("/api/datasets/ds")).json()
    assert single == listed
    return listed


def _finish(job_type, status, message=""):
    with deps._session_factory() as s:
        s.add(Job(dataset="ds", type=job_type, params={}, status=status, message=message))
        s.commit()


@pytest.mark.anyio
async def test_sync_queues_a_job(client, synced):
    r = await client.post("/api/datasets/ds/sync")
    assert r.status_code == 200
    assert isinstance(r.json()["job_id"], int)


@pytest.mark.anyio
async def test_sync_says_why_it_cannot_work(client, synced):
    mark_diverged(synced)
    r = await client.post("/api/datasets/ds/sync")
    assert r.status_code == 409
    assert "Resolve the dataset" in r.json()["detail"]


@pytest.mark.anyio
async def test_resolve_queues_a_job_for_a_diverged_dataset(client, synced):
    assert (await client.post("/api/datasets/ds/resolve")).status_code == 409   # in step
    mark_diverged(synced)
    assert (await client.post("/api/datasets/ds/resolve")).status_code == 200
    r = await client.post("/api/datasets/ds/resolve")
    assert r.status_code == 409
    assert r.json()["detail"] == "A resolve of this dataset is already queued."


@pytest.mark.anyio
async def test_a_folder_without_a_marker_is_unlinked_and_can_be_resolved(client, synced):
    assert (await _row(client))["unlinked"] is False
    (synced / ".plt-sync.json").unlink()
    row = await _row(client)
    assert row["unlinked"] is True
    assert row["ready"] is True             # labeling goes on meanwhile
    assert (await client.post("/api/datasets/ds/sync")).status_code == 409
    assert (await client.post("/api/datasets/ds/resolve")).status_code == 200


@pytest.mark.anyio
async def test_a_local_only_folder_is_not_unlinked(client, synced, catalog_path):
    (synced / ".plt-sync.json").unlink()
    catalog_path.write_text("datasets:\n  - name: ds\nmodels: []\n")
    assert (await _row(client))["unlinked"] is False
    assert (await client.post("/api/datasets/ds/resolve")).status_code == 400


@pytest.mark.anyio
async def test_the_row_tells_how_the_last_sync_went(client, synced):
    assert (await _row(client))["last_sync"] is None
    _finish("sync", "error", "HuggingFace refused access")
    _finish("download", "done")
    last = (await _row(client))["last_sync"]
    assert (last["status"], last["message"]) == ("error", "HuggingFace refused access")
    assert datetime.datetime.fromisoformat(last["at"]).tzinfo is not None
    _finish("resolve", "done")
    assert (await _row(client))["last_sync"]["status"] == "done"


@pytest.mark.anyio
async def test_the_row_tells_whether_syncing_is_on(client, synced):
    assert (await _row(client))["sync_enabled"] is True
    deps.get_config().sync_enabled = False
    assert (await _row(client))["sync_enabled"] is False
    assert (await client.post("/api/datasets/ds/sync")).status_code == 400


@pytest.mark.anyio
async def test_a_broken_catalog_is_named_instead_of_an_unknown_dataset(client, synced, catalog_path):
    catalog_path.write_text("datasets: [oops\n")
    r = await client.post("/api/datasets/ds/sync")
    assert r.status_code == 409
    assert "catalog cannot be read" in r.json()["detail"]


@pytest.mark.anyio
async def test_sync_rejects_a_local_only_dataset(client, catalog_path):
    catalog_path.write_text("datasets:\n  - name: ds\nmodels: []\n")
    assert (await client.post("/api/datasets/ds/sync")).status_code == 400


@pytest.mark.anyio
async def test_a_second_sync_is_rejected(client, synced):
    assert (await client.post("/api/datasets/ds/sync")).status_code == 200
    assert (await client.post("/api/datasets/ds/sync")).status_code == 409


@pytest.mark.anyio
async def test_pending_preview_lists_paths_and_ages(client, catalog_path, datasets_root):
    catalog_path.write_text("datasets:\n  - name: ds\n    repo: a/b\nmodels: []\n")
    (datasets_root / "ds" / "labels").mkdir(parents=True)
    from app.hf import changes
    import app.deps as deps
    changes.record(deps._session_factory, catalog_path,
                   datasets_root / "ds", "labels/1.txt", "add")
    body = (await client.get("/api/datasets/ds/pending")).json()
    assert body["count"] == 1
    assert body["changes"][0]["path"] == "labels/1.txt"
    assert body["changes"][0]["op"] == "add"
    assert "age_seconds" in body["changes"][0]


@pytest.mark.anyio
async def test_dataset_rows_carry_pending_and_diverged(client, catalog_path):
    catalog_path.write_text("datasets:\n  - name: ds\n    repo: a/b\nmodels: []\n")
    row = [r for r in (await client.get("/api/datasets")).json() if r["name"] == "ds"][0]
    assert row["pending_changes"] == 0
    assert row["diverged"] is False


@pytest.mark.anyio
async def test_both_dataset_endpoints_agree_on_the_pending_count(
        client, catalog_path, datasets_root):
    """Zero-vs-zero cannot catch a one-sided wiring; this uses a real value.

    One endpoint reporting unsynced work while the other reports none is worse
    than either answer alone.
    """
    catalog_path.write_text("datasets:\n  - name: ds\n    repo: a/b\nmodels: []\n")
    (datasets_root / "ds" / "labels").mkdir(parents=True)
    import app.deps as deps
    from app.hf import changes
    for i in range(3):
        changes.record(lambda: deps._session_factory(), catalog_path,
                       datasets_root / "ds", f"labels/{i}.txt", "add")

    listed = [r for r in (await client.get("/api/datasets")).json()
              if r["name"] == "ds"][0]
    single = (await client.get("/api/datasets/ds")).json()
    assert listed["pending_changes"] == 3
    assert single["pending_changes"] == listed["pending_changes"]


@pytest.mark.anyio
async def test_pending_count_is_distinct_files_not_edit_rows(
        client, catalog_path, datasets_root):
    """Edit one label three times: the row badge (pending_count) says 1
    unsynced file, and the preview's count must say the same thing -- while
    still listing every recorded event."""
    catalog_path.write_text("datasets:\n  - name: ds\n    repo: a/b\nmodels: []\n")
    (datasets_root / "ds" / "labels").mkdir(parents=True)
    from app.hf import changes
    import app.deps as deps
    for _ in range(3):
        changes.record(deps._session_factory, catalog_path,
                       datasets_root / "ds", "labels/1.txt", "add")

    body = (await client.get("/api/datasets/ds/pending")).json()
    row = [r for r in (await client.get("/api/datasets")).json() if r["name"] == "ds"][0]
    assert body["count"] == 1
    assert row["pending_changes"] == 1
    assert body["count"] == row["pending_changes"]
    assert len(body["changes"]) == 3


@pytest.mark.anyio
async def test_pending_404s_for_an_unknown_dataset(client, catalog_path):
    """Answering 200 {"count": 0} for a mistyped name tells the caller,
    authoritatively, that a dataset exists and is clean."""
    catalog_path.write_text("datasets: []\nmodels: []\n")
    assert (await client.get("/api/datasets/nope/pending")).status_code == 404


@pytest.mark.anyio
async def test_pending_works_for_a_dataset_only_on_disk(client, catalog_path, datasets_root):
    """Discovered-but-uncatalogued datasets are real and appear in the list."""
    catalog_path.write_text("datasets: []\nmodels: []\n")
    (datasets_root / "ondisk" / "images").mkdir(parents=True)
    r = await client.get("/api/datasets/ondisk/pending")
    assert r.status_code == 200
    assert r.json()["count"] == 0
