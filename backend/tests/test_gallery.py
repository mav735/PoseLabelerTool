import asyncio
import datetime
import io
import os
import threading
import httpx
import pytest
from PIL import Image as PILImage
import app.deps as deps
from app import fswriter, gallery
from app.config import Config
from app.db import make_engine
from app.main import create_app, now_utc
from app.models import Base, Image, Lease, Review, User, create_all

TEST_DB = os.environ.get("TEST_DATABASE_URL",
                         "postgresql+psycopg://plt:plt@localhost:6666/plt_test")

DATASET = "gallery-ds"
PERSON = "0 0.5 0.5 0.1 0.2 " + " ".join("0.4 0.3 2" for _ in range(15))
PAST = datetime.datetime(2026, 1, 2, tzinfo=datetime.timezone.utc)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def ds(tmp_path, monkeypatch):
    ds = tmp_path / "datasets" / DATASET
    (ds / "images").mkdir(parents=True)
    (ds / "labels").mkdir()
    (tmp_path / "models").mkdir()
    cfg = Config(datasets_root=ds.parent, models_root=tmp_path / "models", db_url=TEST_DB)
    monkeypatch.setattr(deps, "_config", cfg)
    monkeypatch.setattr(deps, "_engine", None)
    monkeypatch.setattr(deps, "_session_factory", None)
    Base.metadata.drop_all(make_engine(TEST_DB))
    create_all(deps.get_engine())
    yield ds
    Base.metadata.drop_all(make_engine(TEST_DB))


@pytest.fixture
def client(ds):
    return httpx.AsyncClient(transport=httpx.ASGITransport(app=create_app()), base_url="http://t")


@pytest.fixture
def db(ds):
    session = deps._session_factory()
    session.add_all([User(id=1, username="anna"), User(id=2, username="boris")])
    session.commit()
    yield session
    session.close()


def _add(db, ds, *stems, label=PERSON, **columns):
    for stem in stems:
        PILImage.new("RGB", (64, 48)).save(ds / "images" / f"{stem}.jpg")
        if label is not None:
            (ds / "labels" / f"{stem}.txt").write_text(label)
        db.add(Image(dataset=DATASET, stem=stem, width=64, height=48, **columns))
    db.commit()


def _decide(db, stem, user_id, action, **columns):
    review = Review(dataset=DATASET, stem=stem, task="all", user_id=user_id, action=action, **columns)
    db.add(review)
    db.commit()
    return review


async def _page(c, **params):
    r = await c.get("/api/images", params={"dataset": DATASET, **params})
    assert r.status_code == 200, r.text
    return r.json()


async def _stems(c, **params):
    found = await _page(c, **params)
    assert found["total"] == len(found["items"])
    return [i["stem"] for i in found["items"]]


async def _thumb(c, stem, **headers):
    return await c.get(f"/api/thumb/{stem}", params={"dataset": DATASET}, headers=headers)


@pytest.mark.anyio
async def test_an_image_as_the_gallery_sees_it(client, ds, db):
    _add(db, ds, "1", label=f"{PERSON}\n0 broken\n{PERSON}\n", in_model_labeled=True,
         flag_score=0.62)
    async with client as c:
        [item] = (await _page(c))["items"]
        lease_payload = (await c.get("/api/label/1", params={"dataset": DATASET})).json()
    assert item == {"stem": "1", "status": "todo", "in_trash": False, "prelabeled": True,
                    "instances": lease_payload["instances"], "score": 0.62, "question": None,
                    "last": None, "open_by": None}
    assert [i["src"] for i in item["instances"]] == [0, 2]


@pytest.mark.anyio
async def test_every_status_and_its_filter(client, ds, db):
    _add(db, ds, "todo")
    _add(db, ds, "reviewed", approved=True, in_model_labeled=True)
    _add(db, ds, "unsure", approved=True, question="", asked_by=1, asked_at=PAST)
    _add(db, ds, "dropped", approved=True, deleted=True)
    _add(db, ds, "vanished", deleted=True, question="a scarecrow?", asked_by=1, asked_at=PAST)
    async with client as c:
        for status in ("todo", "reviewed", "unsure"):
            assert await _stems(c, status=status) == [status]
        assert await _stems(c, status="dropped") == ["dropped", "vanished"]
        items = (await _page(c, status=""))["items"]
        bad = await c.get("/api/images", params={"dataset": DATASET, "status": "lost"})
    assert {i["stem"]: i["status"] for i in items} == {s: s for s in ("todo", "reviewed", "unsure")}
    assert not any(i["prelabeled"] for i in items)          # somebody has checked it
    question = next(i["question"] for i in items if i["stem"] == "unsure")
    assert datetime.datetime.fromisoformat(question.pop("at")) == PAST
    assert question == {"text": "", "user": "anna"}
    assert bad.status_code == 422


@pytest.mark.anyio
async def test_the_latest_decision_that_still_stands_counts(client, ds, db):
    _add(db, ds, "1", "2", "3")
    _decide(db, "1", 1, "keep")
    undone = _decide(db, "1", 2, "edit")
    _decide(db, "2", 1, "keep")
    _decide(db, "2", 2, "edit")
    # The same name in another dataset is another image.
    db.add(Review(dataset="other", stem="3", task="all", user_id=2, action="edit"))
    db.commit()
    async with client as c:
        assert await _stems(c, user_id=2) == ["1", "2"]
        undone.undone_at = now_utc()
        db.commit()
        last = {i["stem"]: i["last"] for i in (await _page(c))["items"]}
        assert await _stems(c, user_id=1) == ["1"]
        assert await _stems(c, user_id=2) == ["2"]
        assert await _stems(c, action="keep") == ["1"]
        assert await _stems(c, user_id=2, action="edit") == ["2"]
        assert await _stems(c, user_id=2, action="keep") == []
        assert await _stems(c, user_id=1, action="keep", status="reviewed") == []
    assert datetime.datetime.fromisoformat(last["1"].pop("at")).tzinfo is not None
    assert last["1"] == {"user": "anna", "action": "keep"}
    assert (last["2"]["user"], last["2"]["action"], last["3"]) == ("boris", "edit", None)


@pytest.mark.anyio
async def test_the_search_is_literal(client, ds, db):
    _add(db, ds, "a_b", "aXb", "-dash", "two words", "IMG_1", "100")
    async with client as c:
        for q, found in (("a_b", ["a_b"]), ("_", ["a_b", "IMG_1"]), ("%", []), ("-d", ["-dash"]),
                         ("two w", ["two words"]), ("img", ["IMG_1"]), ("/", []), ("\\", [])):
            assert await _stems(c, q=q) == found, q
        assert (await c.get("/api/images", params={"dataset": DATASET, "q": "\0"})).status_code == 400


@pytest.mark.anyio
async def test_sorting(client, ds, db):
    _add(db, ds, "1", "2", "3", "4")
    _add(db, ds, "5", flag_score=0.4)
    _add(db, ds, "6", flag_score=0.9)
    _decide(db, "4", 1, "keep")
    _decide(db, "2", 1, "keep")
    _decide(db, "6", 1, "keep", undone_at=PAST)
    async with client as c:
        assert await _stems(c) == ["1", "2", "3", "4", "5", "6"]
        assert await _stems(c, sort="recent") == ["2", "4", "1", "3", "5", "6"]
        assert await _stems(c, sort="disputed") == ["6", "5", "1", "2", "3", "4"]


@pytest.mark.anyio
async def test_pages(client, ds, db):
    _add(db, ds, *(f"{n:03}" for n in range(65)))
    async with client as c:
        async def page(**params):
            found = await _page(c, **params)
            return found["total"], [i["stem"] for i in found["items"]]
        total, stems = await page()
        assert (total, len(stems), stems[-1]) == (65, 60, "059")
        assert await page(offset=60) == (65, ["060", "061", "062", "063", "064"])
        assert await page(offset=2, limit=2) == (65, ["002", "003"])
        assert await page(offset=1000) == (65, [])
        for params in ({"limit": 201}, {"limit": 0}, {"offset": -1}):
            r = await c.get("/api/images", params={"dataset": DATASET, **params})
            assert r.status_code == 422


@pytest.mark.anyio
async def test_a_missing_or_broken_label_does_not_break_the_page(client, ds, db):
    _add(db, ds, "1", label=None)
    _add(db, ds, "2")
    (ds / "labels" / "2.txt").write_bytes(b"\xff\xfe\x00 garbage\n")
    _add(db, ds, "3", label=None)
    (ds / "labels" / "3.txt").mkdir()            # cannot be opened
    _add(db, ds, "4", "5")
    (ds / "images" / "4.jpg").unlink()
    async with client as c:
        items = (await _page(c))["items"]
    assert [(i["stem"], len(i["instances"])) for i in items] == [
        ("1", 0), ("2", 0), ("3", 0), ("4", 1), ("5", 1)]


@pytest.mark.anyio
async def test_who_has_an_image_open(client, ds, db):
    _add(db, ds, "1", "2", "3", "4")
    now = now_utc()
    soon, past = now + datetime.timedelta(minutes=1), now - datetime.timedelta(minutes=1)
    for stem, columns in (("1", {"expires_at": soon}),
                          ("2", {"expires_at": soon, "ahead": True}),
                          ("3", {"expires_at": past}),
                          ("4", {"expires_at": soon, "released_at": now})):
        db.add(Lease(dataset=DATASET, stem=stem, task="all", user_id=2, **columns))
    db.commit()
    async with client as c:
        items = (await _page(c))["items"]
    assert [i["open_by"] for i in items] == ["boris", None, None, None]


@pytest.mark.anyio
async def test_a_dropped_image_shows_what_is_in_the_trash(client, ds, db):
    _add(db, ds, "1", "2")
    _add(db, ds, "3", label=None)
    for stem in ("1", "2", "3"):
        fswriter.move_to_trash(ds, "", stem)
        db.get(Image, (DATASET, stem)).deleted = True
    db.commit()
    fswriter.purge_trash(ds, stem="2")
    async with client as c:
        items = (await _page(c, status="dropped"))["items"]
        thumbs = [(await _thumb(c, stem)).status_code for stem in ("1", "2", "3")]
    assert [len(i["instances"]) for i in items] == [1, 0, 0]
    assert [i["in_trash"] for i in items] == [True, False, True]
    assert thumbs == [200, 404, 200]


@pytest.mark.anyio
async def test_the_gallery_of_a_new_dataset_scans_it(client, ds):
    PILImage.new("RGB", (64, 48)).save(ds / "images" / "1.jpg")
    async with client as c:
        assert await _stems(c) == ["1"]
        for name, status in (("../etc", 400), ("nope", 404)):
            for path in ("images", "reviewers", "thumb/1"):
                assert (await c.get(f"/api/{path}", params={"dataset": name})).status_code == status


@pytest.mark.anyio
async def test_reviewers(client, ds, db):
    db.add_all([User(id=3, username="Clara"), User(id=4, username="dave")])
    db.commit()
    _add(db, ds, "1")
    _decide(db, "1", 2, "keep")
    _decide(db, "1", 1, "keep")
    _decide(db, "1", 1, "edit")
    _decide(db, "1", 3, "keep", undone_at=PAST)
    db.add(Review(dataset="other", stem="1", task="all", user_id=4, action="keep"))
    db.commit()
    async with client as c:
        r = await c.get("/api/reviewers", params={"dataset": DATASET})
    assert r.json() == [{"user_id": 1, "username": "anna"}, {"user_id": 2, "username": "boris"}]


def _corner(data: bytes):
    """Size and the top left colour of a picture, as a browser shows it."""
    with PILImage.open(io.BytesIO(data)) as im:
        assert im.format == "JPEG" and 0x0112 not in im.getexif()
        return im.size, tuple(round(v / 255) for v in im.convert("RGB").getpixel((4, 4)))


@pytest.mark.anyio
async def test_thumbnails(client, ds, db):
    _add(db, ds, "small", "turned", "png", "broken", "gone")
    images = ds / "images"
    wide = PILImage.new("RGB", (1200, 600), "blue")
    wide.paste("red", (0, 0, 600, 600))
    exif = PILImage.Exif()
    exif[0x0112] = 6                        # shown turned clockwise: red on top
    wide.save(images / "turned.jpg", exif=exif)
    (images / "png.jpg").rename(images / "png.png")
    wide.convert("RGBA").save(images / "png.png")
    (images / "broken.jpg").write_bytes(b"not a picture")
    (images / "gone.jpg").unlink()
    async with client as c:
        sizes = {}
        for stem in ("small", "turned", "png"):
            r = await _thumb(c, stem)
            assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg"
            sizes[stem] = _corner(r.content)
        failures = [(await _thumb(c, stem)).status_code
                    for stem in ("broken", "gone", "unknown", ".abc")]
    assert sizes == {"small": ((64, 48), (0, 0, 0)), "turned": ((160, 320), (1, 0, 0)),
                     "png": ((320, 160), (1, 0, 0))}
    assert failures == [422, 404, 404, 400]


@pytest.mark.anyio
@pytest.mark.parametrize("kind", ["thumb", "image"])
async def test_a_picture_is_sent_again_only_after_a_change(client, ds, db, kind):
    _add(db, ds, "1")
    async with client as c:
        async def get(etag=None):
            return await c.get(f"/api/{kind}/1", params={"dataset": DATASET},
                               headers={"If-None-Match": etag} if etag else {})
        first = await get()
        assert first.headers["cache-control"] == "private, no-cache"
        etag = first.headers["etag"]
        for known in (etag, f'"other", W/{etag}'):          # nginx makes them weak
            again = await get(known)
            assert (again.status_code, again.content) == (304, b"")
            assert (again.headers["etag"], again.headers["cache-control"]) == (
                etag, "private, no-cache")
        PILImage.new("RGB", (32, 32)).save(ds / "images" / "1.jpg")
        changed = await get(etag)
    assert changed.status_code == 200 and changed.headers["etag"] != etag


@pytest.mark.anyio
async def test_thumbnails_leave_threads_and_connections_to_everybody_else(client, ds, db, monkeypatch):
    _add(db, ds, "1")
    go_on = threading.Event()
    monkeypatch.setattr(gallery, "thumbnail", lambda path: go_on.wait(10) and b"")
    async with client as c:
        thumbs = [asyncio.create_task(_thumb(c, "1")) for _ in range(60)]
        try:
            await asyncio.sleep(0.5)
            assert deps.get_engine().pool.checkedout() <= 1       # that of `db`
            await asyncio.wait_for(_page(c), 5)
        finally:
            go_on.set()
            answers = await asyncio.gather(*thumbs)
    assert {r.status_code for r in answers} == {200}
