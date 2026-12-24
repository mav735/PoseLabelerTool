import asyncio
import datetime
import os
import httpx
import pytest
from PIL import Image as PILImage
import app.deps as deps
from app.config import Config
from app.db import make_engine
from app.models import Base, create_all, DedupPair, Image, Lease, User
from app.main import create_app

TEST_DB = os.environ.get("TEST_DATABASE_URL", "postgresql+psycopg://plt:plt@localhost:6666/plt_test")

DATASET = "dedup-ds"


@pytest.fixture
def anyio_backend():
    return "asyncio"


def _make_ds(root, name, stems):
    ds = root / name
    (ds / "images").mkdir(parents=True)
    (ds / "labels").mkdir()
    for s in stems:
        PILImage.new("RGB", (32, 32)).save(ds / "images" / f"{s}.jpg")
        (ds / "labels" / f"{s}.txt").write_text("")
    return ds


@pytest.fixture
def client(tmp_path, monkeypatch):
    datasets_root = tmp_path / "datasets"
    ds = _make_ds(datasets_root, DATASET, ("100", "200"))
    (ds / "model_labeled.txt").write_text("100 x\n200 x\n")
    models_root = tmp_path / "models"
    models_root.mkdir()
    cfg = Config(datasets_root=datasets_root, models_root=models_root, db_url=TEST_DB)
    monkeypatch.setattr(deps, "_config", cfg)
    monkeypatch.setattr(deps, "_engine", None); monkeypatch.setattr(deps, "_session_factory", None)
    Base.metadata.drop_all(make_engine(TEST_DB)); create_all(deps.get_engine())
    s = deps._session_factory()
    s.add_all([User(username="anna"), User(username="boris")])
    s.add(DedupPair(dataset=DATASET, keeper_stem="100", dup_stem="200", diff=1.0,
                    pool="all", status="todo"))
    s.commit(); s.close()
    app = create_app()
    yield httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t"), ds
    Base.metadata.drop_all(make_engine(TEST_DB))


@pytest.mark.anyio
async def test_dedup_next_then_delete(client):
    c, ds = client
    async with c:
        nxt = (await c.post("/api/dedup/next",
                            json={"dataset": DATASET, "user_id": 1})).json()
        assert nxt["keeper"] == "100" and nxt["dup"] == "200"
        r = (await c.post("/api/dedup/resolve",
                          json={"pair_id": nxt["id"], "user_id": 1, "action": "delete"})).json()
        assert r["ok"] is True
        assert (ds / ".trash" / "200.jpg").exists()
        assert (await c.post("/api/dedup/next",
                             json={"dataset": DATASET, "user_id": 1})).json()["id"] is None


@pytest.mark.anyio
async def test_dedup_next_scans_so_the_images_serve(client):
    # Setup -> Tools -> dedup review never touches /api/lease or /api/stats,
    # so nothing else on that path creates the Image rows the image endpoints
    # need to resolve a shard. /api/dedup/next has to scan by itself.
    c, _ = client
    async with c:
        nxt = (await c.post("/api/dedup/next",
                            json={"dataset": DATASET, "user_id": 1})).json()
        for stem in (nxt["keeper"], nxt["dup"]):
            r = await c.get(f"/api/image/{stem}", params={"dataset": DATASET})
            assert r.status_code == 200, stem
            assert r.headers["content-type"] == "image/jpeg"
        assert (await c.get(f"/api/label/{nxt['dup']}",
                            params={"dataset": DATASET})).status_code == 200


@pytest.mark.anyio
async def test_dedup_resolve_rejects_bad_action(client):
    c, _ = client
    async with c:
        nxt = (await c.post("/api/dedup/next",
                            json={"dataset": DATASET, "user_id": 1})).json()
        r = await c.post("/api/dedup/resolve",
                         json={"pair_id": nxt["id"], "user_id": 1, "action": "frobnicate"})
        assert r.status_code == 422


@pytest.mark.anyio
async def test_dedup_resolve_requires_leased(client):
    c, _ = client
    async with c:
        nxt = (await c.post("/api/dedup/next",
                            json={"dataset": DATASET, "user_id": 1})).json()
        await c.post("/api/dedup/resolve", json={"pair_id": nxt["id"], "user_id": 1, "action": "keep"})
        # already done -> second resolve is 409
        r = await c.post("/api/dedup/resolve", json={"pair_id": nxt["id"], "user_id": 1, "action": "keep"})
        assert r.status_code == 409


@pytest.mark.anyio
async def test_dedup_next_only_serves_its_own_dataset(client):
    c, ds = client
    other = _make_ds(ds.parent, "other-ds", ("300", "400"))
    s = deps._session_factory()
    s.add(DedupPair(dataset="other-ds", keeper_stem="300", dup_stem="400", diff=2.0,
                    pool="all", status="todo"))
    s.commit(); s.close()
    async with c:
        nxt = (await c.post("/api/dedup/next",
                            json={"dataset": "other-ds", "user_id": 1})).json()
        assert nxt["keeper"] == "300" and nxt["dup"] == "400"
        # resolving takes the dataset from the pair row, not the request
        assert (await c.post("/api/dedup/resolve",
                             json={"pair_id": nxt["id"], "user_id": 1,
                                   "action": "delete"})).json()["ok"] is True
        assert (other / ".trash" / "400.jpg").exists()
        assert not (ds / ".trash").exists()


@pytest.mark.anyio
async def test_dedup_next_rejects_a_bad_dataset(client):
    c, _ = client
    async with c:
        r = await c.post("/api/dedup/next", json={"dataset": "../etc", "user_id": 1})
        assert r.status_code == 400


async def _next(c, user_id=1):
    r = await c.post("/api/dedup/next", json={"dataset": DATASET, "user_id": user_id})
    assert r.status_code == 200, r.text
    return r.json()


async def _resolve(c, pair_id, action, user_id=1):
    return await c.post("/api/dedup/resolve",
                        json={"pair_id": pair_id, "user_id": user_id, "action": action})


async def _release(c, pair_id, user_id=1):
    return (await c.post("/api/dedup/release",
                         json={"pair_id": pair_id, "user_id": user_id})).json()


def _db(fn):
    """Look at or change the database the way somebody else would."""
    s = deps._session_factory()
    try:
        out = fn(s)
        s.commit()
        return out
    finally:
        s.close()


def _add_pairs(ds, *pairs):
    """Queue more pairs, creating the images they need."""
    for st in {st for p in pairs for st in p}:
        path = ds / "images" / f"{st}.jpg"
        if not path.exists():
            PILImage.new("RGB", (32, 32)).save(path)
    _db(lambda s: s.add_all([DedupPair(dataset=DATASET, keeper_stem=k, dup_stem=d, diff=1.0,
                                       pool="all", status="todo") for k, d in pairs]))


def _pair(pair_id):
    return _db(lambda s: s.get(DedupPair, pair_id))


def _set(stem, **values):
    def change(s):
        for name, value in values.items():
            setattr(s.get(Image, (DATASET, stem)), name, value)
    _db(change)


@pytest.mark.anyio
async def test_next_gives_the_user_their_own_pair_again(client):
    c, ds = client
    _add_pairs(ds, ("300", "400"))
    async with c:
        mine = await _next(c, 1)
        theirs = await _next(c, 2)
        assert (mine["keeper"], theirs["keeper"]) == ("100", "300")
        assert mine["remaining"] == theirs["remaining"] == 2
        assert await _next(c, 1) == mine                # a reload, a second tab
        # Everything is taken: nothing for a third person, but the work is not over.
        _db(lambda s: s.add(User(username="vera")))
        assert await _next(c, 3) == {"id": None, "remaining": 2}


@pytest.mark.anyio
async def test_an_abandoned_pair_is_offered_again(client):
    c, _ = client
    async with c:
        pair = await _next(c, 1)
        assert (await _next(c, 2))["id"] is None
        long_ago = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(seconds=181)
        _db(lambda s: setattr(s.get(DedupPair, pair["id"]), "leased_at", long_ago))
        assert (await _next(c, 2))["id"] == pair["id"]
        r = await _resolve(c, pair["id"], "delete", user_id=1)
        assert r.status_code == 409
        assert r.json()["detail"] == "boris is looking at this pair now"


@pytest.mark.anyio
async def test_a_released_pair_goes_to_the_end_of_the_queue(client):
    c, ds = client
    _add_pairs(ds, ("300", "400"))
    async with c:
        first = await _next(c, 1)
        assert await _release(c, first["id"], user_id=2) == {"ok": False}
        assert await _release(c, first["id"]) == {"ok": True}
        assert await _release(c, first["id"]) == {"ok": False}
        assert (await _resolve(c, first["id"], "keep")).status_code == 409
        second = await _next(c, 1)
        assert second["keeper"] == "300"
        await _resolve(c, second["id"], "keep")
        assert (await _next(c, 1))["id"] == first["id"]


@pytest.mark.anyio
async def test_no_pair_is_given_to_two_people(client):
    c, ds = client
    _add_pairs(ds, *((str(n), str(n + 1)) for n in range(300, 330, 2)))
    _db(lambda s: s.add_all([User(username=f"u{n}") for n in range(3, 13)]))
    async with c:
        got = await asyncio.gather(*(_next(c, n) for n in range(1, 13)))
    assert len({g["id"] for g in got}) == 12
    assert None not in {g["id"] for g in got}


@pytest.mark.anyio
async def test_delete_keeper_removes_the_other_image(client):
    c, ds = client
    async with c:
        pair = await _next(c)
        assert (await _resolve(c, pair["id"], "delete_keeper")).json() == {
            "ok": True, "deleted": "100"}
        assert not (ds / "images" / "100.jpg").exists()
        assert (ds / "images" / "200.jpg").exists()
        assert "100" not in (ds / "model_labeled.txt").read_text()
        assert _db(lambda s: s.get(Image, (DATASET, "100"))).deleted is True


@pytest.mark.anyio
async def test_the_approved_image_is_the_keeper(client):
    c, ds = client
    async with c:
        await c.post("/api/scan", params={"dataset": DATASET})
        _set("200", approved=True)          # a person corrected the "duplicate"
        pair = await _next(c)
        assert (pair["keeper"], pair["dup"]) == ("200", "100")
        assert (pair["keeper_approved"], pair["dup_approved"]) == (True, False)
        await _resolve(c, pair["id"], "delete")
        assert (ds / "images" / "200.jpg").exists()
        assert not (ds / "images" / "100.jpg").exists()


@pytest.mark.anyio
async def test_a_pair_with_a_missing_image_is_closed_silently(client):
    c, ds = client
    _add_pairs(ds, ("300", "400"), ("500", "600"))
    async with c:
        await c.post("/api/scan", params={"dataset": DATASET})
        _set("100", deleted=True)                       # dropped in review
        (ds / "images" / "400.jpg").unlink()            # removed by hand
        pair = await _next(c)
        assert pair["keeper"] == "500" and pair["remaining"] == 1


@pytest.mark.anyio
@pytest.mark.parametrize("gone", ["100", "200"])
async def test_the_last_copy_is_never_deleted(client, gone):
    c, ds = client
    async with c:
        pair = await _next(c)
        _set(gone, deleted=True)                        # dropped in review meanwhile
        (ds / "images" / f"{gone}.jpg").unlink()
        assert (await _resolve(c, pair["id"], "delete")).json() == {"ok": True, "deleted": None}
        left = {"100", "200"} - {gone}
        assert {p.stem for p in (ds / "images").iterdir()} == left
        assert _pair(pair["id"]).status == "done"
        assert await _next(c) == {"id": None, "remaining": 0}


@pytest.mark.anyio
async def test_a_delete_closes_the_other_pairs_of_that_image(client):
    c, ds = client
    _add_pairs(ds, ("200", "300"), ("300", "400"))
    async with c:
        mine, theirs = await _next(c, 1), await _next(c, 2)
        await _resolve(c, mine["id"], "delete")         # removes 200, which boris has open too
        assert (await _resolve(c, theirs["id"], "delete", user_id=2)).json() == {
            "ok": True, "deleted": None}
        assert (ds / "images" / "300.jpg").exists()     # his pair had no second copy any more
        assert (await _next(c, 2))["keeper"] == "300"


@pytest.mark.anyio
@pytest.mark.parametrize("holder, sentence", [
    (2, "boris is working on this image now"), (1, "you have this image open in review")])
async def test_an_image_open_in_review_is_not_deleted(client, holder, sentence):
    c, ds = client
    async with c:
        pair = await _next(c)
        now, minutes = datetime.datetime.now(datetime.timezone.utc), datetime.timedelta(minutes=3)
        _db(lambda s: s.add_all([
            Lease(dataset=DATASET, stem="200", task="all", user_id=holder, expires_at=now + minutes),
            # Expired; the sweeper just has not come round to it yet.
            Lease(dataset=DATASET, stem="100", task="all", user_id=holder, expires_at=now - minutes)]))
        r = await _resolve(c, pair["id"], "delete")
        assert (r.status_code, r.json()["detail"]) == (409, sentence)
        assert (ds / "images" / "200.jpg").exists()
        assert _pair(pair["id"]).status == "leased"
        # The other image is free, and so is the decision to keep both.
        assert (await _resolve(c, pair["id"], "delete_keeper")).status_code == 200


@pytest.mark.anyio
@pytest.mark.parametrize("holder", [1, 2])
async def test_an_image_that_is_only_held_ahead_can_be_deleted(client, holder):
    c, ds = client
    async with c:
        pair = await _next(c)
        now, minutes = datetime.datetime.now(datetime.timezone.utc), datetime.timedelta(minutes=3)
        _db(lambda s: s.add(Lease(dataset=DATASET, stem="200", task="all", user_id=holder,
                                  ahead=True, expires_at=now + minutes)))
        assert (await _resolve(c, pair["id"], "delete")).json() == {"ok": True, "deleted": "200"}
        assert _db(lambda s: s.query(Lease).one()).released_at is not None


@pytest.mark.anyio
async def test_a_delete_waits_for_a_submit_in_progress(client):
    c, ds = client
    async with c:
        pair = await _next(c)
        s = deps._session_factory()
        try:
            # What a submit does: lock the row, write the files, commit. This one
            # drops the original, so its duplicate becomes the last copy.
            row = s.get(Image, (DATASET, "100"), with_for_update=True)
            waiting = asyncio.create_task(_resolve(c, pair["id"], "delete"))
            await asyncio.sleep(0.3)
            assert not waiting.done()
            row.deleted = True
            s.commit()
        finally:
            s.close()
        assert (await waiting).json() == {"ok": True, "deleted": None}
        assert (ds / "images" / "200.jpg").exists()


@pytest.mark.anyio
async def test_an_unknown_user_or_pair_is_an_answer_not_an_error(client):
    c, _ = client
    async with c:
        r = await c.post("/api/dedup/next", json={"dataset": DATASET, "user_id": 77})
        assert (r.status_code, r.json()["detail"]) == (401, "unknown user")
        assert (await _resolve(c, 1, "keep", user_id=77)).status_code == 401
        assert (await _resolve(c, 999, "keep")).status_code == 404
        assert (await _resolve(c, 2**40, "keep")).status_code == 400
