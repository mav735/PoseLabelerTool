import os
import anyio
import httpx
import pytest
from PIL import Image as PILImage
import app.deps as deps
import app.main as main
from app import fswriter
from app.config import Config
from app.db import make_engine, make_session_factory
from app.models import Base, create_all, Image
from app.main import create_app

TEST_DB = os.environ.get("TEST_DATABASE_URL",
                         "postgresql+psycopg://plt:plt@localhost:6666/plt_test")

DATASET = "review-ds"


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def env(tmp_path, monkeypatch):
    datasets_root = tmp_path / "datasets"
    ds = datasets_root / DATASET
    (ds / "images").mkdir(parents=True)
    (ds / "labels").mkdir()
    for stem in ("100", "200"):
        PILImage.new("RGB", (640, 640)).save(ds / "images" / f"{stem}.jpg")
        (ds / "labels" / f"{stem}.txt").write_text(
            "0 0.5 0.5 0.1 0.2 " + " ".join("0.4 0.3 2" for _ in range(15)))
    (ds / "model_labeled.txt").write_text("100 0.9 r\n200 0.8 r\n")
    models_root = tmp_path / "models"
    models_root.mkdir()
    cfg = Config(datasets_root=datasets_root, models_root=models_root, db_url=TEST_DB)
    monkeypatch.setattr(deps, "_config", cfg)
    monkeypatch.setattr(deps, "_engine", None)
    monkeypatch.setattr(deps, "_session_factory", None)
    engine = make_engine(TEST_DB)
    Base.metadata.drop_all(engine)
    create_all(deps.get_engine())
    Session = make_session_factory(deps.get_engine())
    s = Session()
    s.add_all([Image(dataset=DATASET, stem="100", in_model_labeled=True, has_label=True),
               Image(dataset=DATASET, stem="200", in_model_labeled=True, has_label=True)])
    s.commit()
    s.close()
    engine.dispose()
    yield ds
    Base.metadata.drop_all(make_engine(TEST_DB))


@pytest.fixture
def client(env):
    app = create_app()
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t")


@pytest.mark.anyio
async def test_login_creates_user(client):
    async with client as c:
        r = await c.post("/api/login", json={"username": "alice"})
        assert r.status_code == 200
        assert r.json()["username"] == "alice"
        assert isinstance(r.json()["user_id"], int)


@pytest.mark.anyio
async def test_lease_then_submit_autoadvances(client):
    async with client as c:
        uid = (await c.post("/api/login", json={"username": "bob"})).json()["user_id"]
        r = (await c.post("/api/lease", json={
            "dataset": DATASET, "task": "model", "user_id": uid})).json()
        assert r["stem"] == "100"
        assert r["width"] == 640 and len(r["instances"]) == 1
        nxt = (await c.post("/api/submit", json={
            "dataset": DATASET, "stem": "100", "task": "model", "user_id": uid,
            "action": "keep"})).json()
        assert nxt["next"]["stem"] == "200"


@pytest.mark.anyio
async def test_two_users_never_get_same_stem(client):
    async with client as c:
        a = (await c.post("/api/login", json={"username": "a"})).json()["user_id"]
        b = (await c.post("/api/login", json={"username": "b"})).json()["user_id"]
        s1 = (await c.post("/api/lease", json={
            "dataset": DATASET, "task": "all", "user_id": a})).json()["stem"]
        s2 = (await c.post("/api/lease", json={
            "dataset": DATASET, "task": "all", "user_id": b})).json()["stem"]
        assert {s1, s2} == {"100", "200"}


@pytest.mark.anyio
async def test_heartbeat_and_release(client):
    async with client as c:
        uid = (await c.post("/api/login", json={"username": "c"})).json()["user_id"]
        lease_id = (await c.post("/api/lease", json={
            "dataset": DATASET, "task": "all", "user_id": uid})).json()["lease_id"]
        assert (await c.post("/api/heartbeat", json={"lease_id": lease_id})).json()["ok"] is True
        assert (await c.post("/api/release", json={"lease_id": lease_id})).json()["ok"] is True
        assert (await c.post("/api/heartbeat", json={"lease_id": lease_id})).json()["ok"] is False


@pytest.mark.anyio
async def test_lease_is_scoped_to_its_dataset(client, env):
    other = env.parent / "other-ds"
    (other / "images").mkdir(parents=True)
    (other / "labels").mkdir()
    PILImage.new("RGB", (640, 640)).save(other / "images" / "900.jpg")
    async with client as c:
        uid = (await c.post("/api/login", json={"username": "d"})).json()["user_id"]
        r = (await c.post("/api/lease", json={
            "dataset": "other-ds", "task": "all", "user_id": uid})).json()
        assert r["stem"] == "900"


@pytest.mark.anyio
async def test_submit_rejects_an_unknown_dataset(client):
    async with client as c:
        uid = (await c.post("/api/login", json={"username": "e"})).json()["user_id"]
        r = await c.post("/api/submit", json={
            "dataset": "../etc", "stem": "100", "task": "all", "user_id": uid,
            "action": "keep"})
        assert r.status_code == 400


@pytest.mark.anyio
async def test_stats_are_dataset_scoped(client):
    async with client as c:
        r = await c.get("/api/stats", params={"dataset": DATASET, "task": "all"})
        assert r.status_code == 200 and r.json()["total"] == 2
        assert (await c.get("/api/stats", params={"dataset": "nope", "task": "all"})).status_code == 404


@pytest.mark.anyio
async def test_image_endpoint_serves_from_the_shard(client, env):
    d = env.parent / "sharded"
    (d / "images" / "003").mkdir(parents=True)
    (d / "labels" / "003").mkdir(parents=True)
    PILImage.new("RGB", (640, 640)).save(d / "images" / "003" / "100.jpg")
    async with client as c:
        await c.post("/api/scan", params={"dataset": "sharded"})
        r = await c.get("/api/image/100", params={"dataset": "sharded"})
        assert r.status_code == 200
        assert r.headers["content-type"] == "image/jpeg"


@pytest.mark.anyio
async def test_image_endpoint_404s_for_an_unknown_stem(client, env):
    d = env.parent / "sharded2"
    (d / "images" / "003").mkdir(parents=True)
    async with client as c:
        await c.post("/api/scan", params={"dataset": "sharded2"})
        assert (await c.get("/api/image/999", params={"dataset": "sharded2"})).status_code == 404


@pytest.mark.anyio
async def test_submit_404s_for_a_stem_with_no_row(client, env):
    # Sharded dataset, client-supplied stem that was never scanned: the submit
    # must fail rather than create labels/777.txt at the flat root.
    d = env.parent / "sharded3"
    (d / "images" / "003").mkdir(parents=True)
    (d / "labels" / "003").mkdir(parents=True)
    PILImage.new("RGB", (640, 640)).save(d / "images" / "003" / "100.jpg")
    async with client as c:
        uid = (await c.post("/api/login", json={"username": "f"})).json()["user_id"]
        r = await c.post("/api/submit", json={
            "dataset": "sharded3", "stem": "777", "task": "all", "user_id": uid,
            "action": "clear"})
        assert r.status_code == 404
    assert not (d / "labels" / "777.txt").exists()


async def _user(c, name):
    return (await c.post("/api/login", json={"username": name})).json()["user_id"]


async def _lease(c, uid, task="all", dataset=DATASET):
    return (await c.post("/api/lease", json={
        "dataset": dataset, "task": task, "user_id": uid})).json()


async def _submit(c, uid, stem, action, **more):
    return await c.post("/api/submit", json={
        "dataset": DATASET, "stem": stem, "task": "all", "user_id": uid,
        "action": action, **more})


@pytest.mark.anyio
async def test_an_unknown_user_is_401_and_touches_nothing(client, env):
    before = (env / "labels" / "100.txt").read_bytes()
    async with client as c:
        for path, body in (
                ("lease", {}), ("undo", {}), ("submit", {"stem": "100", "action": "clear"})):
            r = await c.post(f"/api/{path}", json={
                "dataset": DATASET, "task": "all", "user_id": 999, **body})
            assert (r.status_code, r.json()["detail"]) == (401, "unknown user")
    assert (env / "labels" / "100.txt").read_bytes() == before


@pytest.mark.anyio
async def test_submit_on_somebody_elses_image_is_409(client):
    async with client as c:
        anna, boris = await _user(c, "anna"), await _user(c, "boris")
        assert (await _lease(c, anna))["stem"] == "100"
        r = await _submit(c, boris, "100", "clear")
        assert (r.status_code, r.json()["detail"]) == (409, "anna is working on this image now")
        assert (await _submit(c, anna, "100", "keep")).status_code == 200
        r = await _submit(c, boris, "100", "clear")
        assert (r.status_code, r.json()["detail"]) == (409, "this image was already reviewed")


@pytest.mark.anyio
@pytest.mark.parametrize("action", ["edit", "replace"])
async def test_edit_without_instances_is_422(client, env, action):
    async with client as c:
        uid = await _user(c, "anna")
        assert (await _submit(c, uid, "100", action)).status_code == 422
        assert (env / "labels" / "100.txt").read_text() != ""
        assert (await _submit(c, uid, "100", action, instances=[])).status_code == 200


@pytest.mark.anyio
async def test_the_payload_can_be_submitted_back_unchanged(client, env):
    label = env / "labels" / "100.txt"
    label.write_text("1" + label.read_text()[1:] + "\n0 0.5 abc\n")
    async with client as c:
        uid = await _user(c, "anna")
        p = await _lease(c, uid)
        assert p["label_error"] == "row 2 has 3 columns instead of 50"
        assert p["label_warning"] is None and p["flag"] is None
        i = p["instances"][0]
        assert i["src"] == 0
        w, h = p["width"], p["height"]
        r = await _submit(c, uid, "100", "edit", instances=[{
            "src": 0, "kpts": [[x * w, y * h, v] for x, y, v in i["kpts"]],
            "box": [(i["cx"] - i["w"] / 2) * w, (i["cy"] - i["h"] / 2) * h,
                    (i["cx"] + i["w"] / 2) * w, (i["cy"] + i["h"] / 2) * h]}])
        assert r.status_code == 200
    assert label.read_text() == "1 0.5 0.5 0.1 0.2 " + " ".join(["0.4 0.3 2"] * 15) + "\n"


@pytest.mark.anyio
async def test_the_payload_warns_and_explains_the_flag(client, env):
    (env / "labels" / "100.txt").write_text(
        "0 0.5 0.5 0.1 0.2 " + " ".join(["1.2 0.3 2"] * 15))
    (env / "bad_labels.txt").write_text("100 0.62 iou=0.40\n")
    async with client as c:
        await c.post("/api/scan", params={"dataset": DATASET})
        p = (await c.get("/api/label/100", params={"dataset": DATASET})).json()
        assert p["label_warning"] == "row 1 goes outside the image" and p["label_error"] is None
        assert p["flag"] == {"score": 0.62, "reason": "iou=0.40"}


@pytest.mark.anyio
async def test_a_next_image_that_cannot_be_read_never_fails_the_submit(client, env):
    async with client as c:
        uid = await _user(c, "anna")
        await _lease(c, uid)
        (env / "labels" / "200.txt").write_bytes(b"\xff\xfe not a label")
        (env / "images" / "200.jpg").write_bytes(b"")
        nxt = (await _submit(c, uid, "100", "keep")).json()["next"]
        assert nxt["stem"] == "200" and nxt["instances"] == [] and nxt["label_error"]


@pytest.mark.anyio
async def test_a_crash_while_leasing_the_next_image_never_fails_the_submit(
        client, env, monkeypatch):
    async with client as c:
        uid = await _user(c, "anna")
        await _lease(c, uid)
        monkeypatch.setattr(main, "label_payload", lambda *_a: 1 / 0)
        r = await _submit(c, uid, "100", "keep")
        assert (r.status_code, r.json()) == (200, {"next": None, "held": 0})
    assert (env / "reviewed_keep.txt").read_text() == "100\n"


@pytest.mark.anyio
async def test_images_without_a_file_are_passed_over(client, env):
    (env / "images" / "100.jpg").unlink()
    async with client as c:
        uid = await _user(c, "anna")
        assert (await _lease(c, uid))["stem"] == "200"


@pytest.mark.anyio
async def test_held_counts_what_other_people_have_open(client):
    async with client as c:
        anna, boris = await _user(c, "anna"), await _user(c, "boris")
        await _lease(c, anna)
        await _lease(c, boris)
        assert await _lease(c, await _user(c, "vera")) == {"stem": None, "held": 2}
        assert (await _submit(c, anna, "100", "keep")).json() == {"next": None, "held": 1}
        assert (await _submit(c, boris, "200", "keep")).json() == {"next": None, "held": 0}


@pytest.mark.anyio
async def test_lease_gives_the_users_own_image_back_after_a_reload(client):
    async with client as c:
        uid = await _user(c, "anna")
        first = await _lease(c, uid)
        again = await _lease(c, uid)
        assert (again["stem"], again["lease_id"]) == (first["stem"], first["lease_id"])
        # Two tabs: a submit moves on to a new image, never to the other tab's.
        assert (await _lease(c, uid, task="model"))["stem"] == "200"
        r = await _submit(c, uid, "100", "keep")
        assert r.json()["next"] is None


@pytest.mark.anyio
async def test_undo_api(client, env):
    before = (env / "labels" / "100.txt").read_bytes()
    async with client as c:
        uid = await _user(c, "anna")
        await _lease(c, uid)
        nxt = (await _submit(c, uid, "100", "clear")).json()["next"]
        body = {"dataset": DATASET, "task": "all", "user_id": uid}
        r = (await c.post("/api/undo", json={**body, "lease_id": nxt["lease_id"]})).json()
        assert (r["stem"], r["undone"], len(r["instances"])) == ("100", "clear", 1)
        assert (await c.post("/api/heartbeat", json={"lease_id": r["lease_id"]})).json()["ok"] is True
        assert (await c.post("/api/heartbeat", json={"lease_id": nxt["lease_id"]})).json()["ok"] is False
        r = await c.post("/api/undo", json=body)
        assert (r.status_code, r.json()["detail"]) == (404, "nothing to undo")
    assert (env / "labels" / "100.txt").read_bytes() == before


@pytest.mark.anyio
async def test_a_full_disk_is_explained(client, monkeypatch):
    def full_disk(*_args):
        raise OSError(28, "No space left on device")

    async with client as c:
        uid = await _user(c, "anna")
        monkeypatch.setattr(fswriter, "append_keep", full_disk)
        r = await _submit(c, uid, "100", "keep")
        assert r.status_code == 500 and "No space left on device" in r.json()["detail"]


@pytest.mark.anyio
async def test_two_scans_at_once_both_succeed(client, env):
    d = env.parent / "fresh"
    (d / "images").mkdir(parents=True)
    for n in range(20):
        PILImage.new("RGB", (32, 32)).save(d / "images" / f"{n}.jpg")
    got = []

    async def one(c):
        got.append((await c.post("/api/scan", params={"dataset": "fresh"})).json()["scanned"])

    async with client as c, anyio.create_task_group() as tg:
        for _ in range(4):
            tg.start_soon(one, c)
    assert got == [20] * 4


@pytest.mark.anyio
async def test_a_first_login_by_two_browsers_at_once(client):
    got = []

    async def one(c):
        r = await c.post("/api/login", json={"username": "anna"})
        got.append((r.status_code, r.json()["user_id"]))

    async with client as c, anyio.create_task_group() as tg:
        for _ in range(8):
            tg.start_soon(one, c)
    assert len(set(got)) == 1 and got[0][0] == 200


@pytest.mark.anyio
async def test_people_leasing_and_submitting_at_once(client, env):
    """No lost submit, no image given to two people, no unique violation."""
    for n in range(300, 360):
        PILImage.new("RGB", (32, 32)).save(env / "images" / f"{n}.jpg")
    done, statuses = [], []

    async def person(c, name):
        uid = await _user(c, name)
        cur = await _lease(c, uid)
        while cur and cur["stem"]:
            r = await _submit(c, uid, cur["stem"], "keep")
            statuses.append(r.status_code)
            done.append(cur["stem"])
            cur = r.json()["next"]

    async with client as c:
        await c.post("/api/scan", params={"dataset": DATASET})
        async with anyio.create_task_group() as tg:
            for i in range(12):
                tg.start_soon(person, c, f"p{i}")
    assert set(statuses) == {200}
    assert len(done) == len(set(done)) == 62
    s = deps._session_factory()
    try:
        assert s.query(Image).filter(Image.approved.is_(True)).count() == 62
    finally:
        s.close()
    assert len((env / "reviewed_keep.txt").read_text().split()) == 62
