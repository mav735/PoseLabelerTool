"""Second looks through the API: what the second person sees, and the numbers."""
import datetime

import pytest
from PIL import Image as PILImage

import app.deps as deps
from app import checks
from app.models import Check, DatasetSettings, Image, Lease, PendingChange, Review
from tests.test_review_api import (DATASET, _add_images, _lease, _open, _submit, _user,  # noqa: F401
                                   anyio_backend, client, env)

PERSON = "0 0.5 0.5 0.1 0.2 " + " ".join("0.4 0.3 2" for _ in range(15))


@pytest.fixture
def db(env, monkeypatch):                               # noqa: F811
    monkeypatch.setattr(checks, "MAX_SHARE", 1)
    session = deps._session_factory()
    session.add(DatasetSettings(dataset=DATASET, check_share=1))
    session.commit()
    yield session
    session.close()


async def _team(c):
    return [await _user(c, name) for name in ("anna", "boris", "vera")]


async def _decide(c, uid, stem, action, **more):
    """Submit, and leave the next image to others."""
    r = await _submit(c, uid, stem, action, **more)
    assert r.status_code == 200, r.text
    if r.json()["next"]:
        await c.post("/api/release", json={"lease_id": r.json()["next"]["lease_id"]})


async def _quality(c):
    r = await c.get("/api/quality", params={"dataset": DATASET})
    assert r.status_code == 200, r.text
    return r.json()


async def _disputes(c, **params):
    r = await c.get("/api/checks", params={"dataset": DATASET, **params})
    assert r.status_code == 200, r.text
    return r.json()


async def _settle(c, uid, choice, check_id):
    return await c.post(f"/api/checks/{check_id}/settle", json={"user_id": uid, "choice": choice})


def _moved(payload, k=0, by=0.05):
    """The people of a payload as the browser sends them, with one point elsewhere."""
    w, h = payload["width"], payload["height"]
    out = []
    for i in payload["instances"]:
        kpts = [[x * w, y * h, v] for x, y, v in i["kpts"]]
        kpts[k][0] += by * w
        out.append({"src": i["src"], "kpts": kpts, "box": [
            (i["cx"] - i["w"] / 2) * w, (i["cy"] - i["h"] / 2) * h,
            (i["cx"] + i["w"] / 2) * w, (i["cy"] + i["h"] / 2) * h]})
    return out


def _same_but_for(a, b, *keys):
    assert list(a) == list(b)
    assert {k: v for k, v in a.items() if k not in keys} == {k: v for k, v in b.items() if k not in keys}


@pytest.mark.anyio
@pytest.mark.parametrize("task", ["all", "model"])
async def test_the_second_person_sees_what_the_first_one_saw(client, env, db, task):    # noqa: F811
    _add_images(env, "300", "400")
    (env / "labels" / "100.txt").write_text(PERSON + "\n0 broken\n1.5" + PERSON[1:] + "\n")
    (env / "model_labeled.txt").write_text("100\n200\n300\n400\n")
    (env / "bad_labels.txt").write_text("100 0.62 iou=0.40\n")
    async with client as c:
        await c.post("/api/scan", params={"dataset": DATASET})
        anna, boris, _vera = await _team(c)
        seen = await _lease(c, anna, task=task)
        assert seen["flag"] and seen["prelabeled"] and seen["label_error"] and seen["label_warning"]
        await _decide(c, anna, "100", "edit", task=task, instances=[])
        again = await _lease(c, boris, task=task)
        _same_but_for(again, seen, "lease_id", "ahead")
        # An ordinary image has the same keys, in the same order.
        ordinary = (await _submit(c, boris, "100", "clear", task=task)).json()
        assert list(ordinary) == ["next"]
        assert list(ordinary["next"]) == list(again) and ordinary["next"]["stem"] == "200"
        _same_but_for((await _lease(c, boris, task=task)), ordinary["next"], "lease_id")            # a reload
        # So has the answer to an undo.
        back = (await c.post("/api/undo", json={
            "dataset": DATASET, "task": task, "user_id": boris,
            "lease_id": ordinary["next"]["lease_id"]})).json()
        assert back.pop("undone") == "clear"
        _same_but_for(back, seen, "lease_id", "ahead")
        r = await c.post("/api/heartbeat", json={"lease_id": back["lease_id"]})
        assert r.json() == {"ok": True}
        assert "100" not in (await _submit(c, anna, "300", "keep", task=task)).text      # not hers


@pytest.mark.anyio
async def test_a_second_look_queues_nothing_for_the_hub(client, env, db):               # noqa: F811
    async with client as c:
        anna, boris, _vera = await _team(c)
        await _decide(c, anna, "100", "clear")
        files = {p: p.read_bytes() for p in env.rglob("*") if p.is_file()}
        assert (await _lease(c, boris))["stem"] == "100"
        r = await _submit(c, boris, "100", "drop")
        assert r.json()["next"]["stem"] == "200"
        assert {p: p.read_bytes() for p in env.rglob("*") if p.is_file()} == files
        assert db.query(PendingChange).count() == 0
        stats = (await c.get("/api/stats", params={"dataset": DATASET, "task": "all"})).json()
        assert (stats["done"], stats["leased"], stats["todo"]) == (1, 1, 0)


@pytest.mark.anyio
async def test_an_image_on_somebodys_screen_for_a_second_look(client, env, db):         # noqa: F811
    _add_images(env, "300")
    async with client as c:
        await c.post("/api/scan", params={"dataset": DATASET})
        anna, boris, vera = await _team(c)
        await _decide(c, anna, "100", "clear")
        assert (await _lease(c, boris))["stem"] == "100"
        page = (await c.get("/api/images", params={"dataset": DATASET, "status": "reviewed"})).json()
        assert [(i["stem"], i["open_by"], i["last"]["user"]) for i in page["items"]] == [
            ("100", None, "anna")]
        assert (await _open(c, vera, "100")).json()["instances"] == []      # as it is now
        r = await _submit(c, boris, "100", "keep")
        assert (r.status_code, r.json()["detail"]) == (409, "this image was already reviewed")
        assert (await _lease(c, boris))["stem"] == "200"


@pytest.mark.anyio
async def test_a_second_look_that_ends_while_it_is_handed_out(client, env, db, monkeypatch):    # noqa: F811
    from app import main
    real = main._leased_image

    def taken_away(session, dataset, *args):
        img = real(session, dataset, *args)
        if img is not None and img.stem == "100":
            session.query(Lease).filter_by(stem="100").update({"released_at": main.now_utc()})
            session.query(Check).update({"status": "void"})
            session.commit()
        return img

    async with client as c:
        anna, boris, _vera = await _team(c)
        await _decide(c, anna, "100", "keep")
        monkeypatch.setattr(main, "_leased_image", taken_away)
        assert (await _lease(c, boris))["stem"] == "200"


@pytest.mark.anyio
async def test_the_share(client, env):                  # noqa: F811
    async with client as c:
        assert await _quality(c) == {
            "share": 0, "checks": {"open": 0, "agreed": 0, "disputed": 0, "settled": 0},
            "people": [], "points": [{"k": k, "compared": 0, "differ": 0} for k in range(15)]}
        for share in (0.05, 0.2, 0):
            r = await c.post("/api/quality", json={"dataset": DATASET, "share": share})
            assert r.json() == {"ok": True}
            assert (await _quality(c))["share"] == share
        for share in (0.21, -0.1, "a lot", None):
            r = await c.post("/api/quality", json={"dataset": DATASET, "share": share})
            assert r.status_code == 422
        for name, status in (("../etc", 400), ("nope", 404)):
            r = await c.post("/api/quality", json={"dataset": name, "share": 0})
            assert r.status_code == status
            for path in ("quality", "checks"):
                assert (await c.get(f"/api/{path}", params={"dataset": name})).status_code == status


@pytest.mark.anyio
async def test_a_dispute_from_the_answer_to_the_settling(client, env, db):              # noqa: F811
    async with client as c:
        anna, boris, vera = await _team(c)
        seen = await _lease(c, anna)
        await _decide(c, anna, "100", "edit", instances=_moved(seen, k=7))
        [check] = db.query(Check).all()
        assert await _disputes(c) == {"total": 0, "items": []}
        assert (await c.get(f"/api/checks/{check.id}")).status_code == 404      # nobody hears of it
        assert (await _settle(c, vera, "first", check.id)).status_code == 404

        again = await _lease(c, boris)
        await _decide(c, boris, "100", "edit", instances=_moved(again, k=8))
        found = await _disputes(c)
        [item] = found["items"]
        at = datetime.datetime.fromisoformat(item.pop("answered_at"))
        assert at.tzinfo and (found["total"], item) == (
            1, {"id": check.id, "stem": "100", "first": "anna", "second": "boris"})
        info = (await c.get(f"/api/checks/{check.id}")).json()
        assert {k: info[k] for k in ("id", "stem", "width", "height", "status")} == {
            "id": check.id, "stem": "100", "width": 640, "height": 640, "status": "disputed"}
        assert [(info[s]["user"], info[s]["action"], info[s]["comment"]) for s in ("first", "second")] == [
            ("anna", "edit", ""), ("boris", "edit", "")]
        assert [info[s]["instances"][0]["kpts"][k][0] for s in ("first", "second") for k in (7, 8)] == [
            0.45, 0.4, 0.4, 0.45]
        assert info["result"] == {"missing": [], "extra": [], "points": [
            {"first": 0, "second": 0, "k": k, "d": 0.25} for k in (7, 8)]}

        body = {"dataset": DATASET, "user_id": vera}
        assert (await _settle(c, 999, "second", check.id)).status_code == 401
        assert (await _settle(c, vera, "third", check.id)).status_code == 422
        assert (await _settle(c, vera, "second", 999)).status_code == 404
        assert (await _settle(c, vera, "second", check.id)).json() == {"ok": True}
        r = await _settle(c, vera, "second", check.id)
        assert r.status_code == 409 and "settled already" in r.json()["detail"]
        assert await _disputes(c) == {"total": 0, "items": []}
        assert [i["id"] for i in (await _disputes(c, status="settled"))["items"]] == [check.id]
        after = (await c.get(f"/api/checks/{check.id}")).json()
        assert {**after, "status": "disputed"} == info                          # both answers, still
        r = (await c.post("/api/undo", json=body)).json()
        assert (r["stem"], r["undone"]) == ("100", "edit")
        assert (await _disputes(c))["total"] == 1
        r = await _settle(c, boris, "first", check.id)
        assert (r.status_code, r.json()["detail"]) == (409, "vera is working on this image now")
        await c.post("/api/release", json={"lease_id": r.json().get("lease_id", 0)})
        assert (await _settle(c, vera, "first", check.id)).status_code == 200


@pytest.mark.anyio
async def test_a_question_and_people_only_one_of_them_has(client, env, db):             # noqa: F811
    async with client as c:
        anna, boris, vera = await _team(c)
        await _decide(c, anna, "100", "clear")
        await _lease(c, boris)
        await _decide(c, boris, "100", "keep")
        await _decide(c, vera, "200", "keep")
        assert (await _lease(c, boris))["stem"] == "200"
        await _decide(c, boris, "200", "unsure", comment="a scarecrow?")
        ids = [i["id"] for i in (await _disputes(c))["items"]]
        one, other = [(await c.get(f"/api/checks/{i}")).json() for i in ids]
        assert (one["result"], one["first"]["instances"]) == (
            {"missing": [], "extra": [0], "points": []}, [])
        assert (other["second"]["action"], other["second"]["comment"]) == ("unsure", "a scarecrow?")
        assert other["result"] == {"missing": [], "extra": [], "points": []}
        assert other["first"]["instances"] == other["second"]["instances"] != []
        assert [i["id"] for i in (await _disputes(c, limit=1, offset=1))["items"]] == ids[1:]
        # The files changed behind our back: the places are those of what is shown.
        (env / "labels" / "100.txt").write_text(PERSON.replace("0.5 0.5 ", "0.9 0.9 ", 1) + f"\n{PERSON}\n")
        assert (await c.get(f"/api/checks/{ids[0]}")).json()["result"]["missing"] == [0]
        # And one that is gone cannot be settled, so it is not offered.
        (env / "images" / "200.jpg").unlink()
        r = await _settle(c, vera, "first", ids[1])
        assert r.status_code == 409 and "gone" in r.json()["detail"]
        assert (await _disputes(c))["total"] == (await _quality(c))["checks"]["disputed"] == 1


def _row(quality, name):
    return next(p for p in quality["people"] if p["username"] == name)


@pytest.mark.anyio
async def test_the_numbers(client, env, db):            # noqa: F811
    _add_images(env, "300", "400", "500", "600")
    for stem in ("300", "400", "500", "600"):
        (env / "labels" / f"{stem}.txt").write_text(PERSON)
    async with client as c:
        await c.post("/api/scan", params={"dataset": DATASET})
        anna, boris, vera = await _team(c)
        await _user(c, "idle")
        seen = await _lease(c, anna)
        await _decide(c, anna, "100", "edit", instances=_moved(seen, k=7))
        await _decide(c, anna, "200", "keep")
        await _decide(c, anna, "300", "clear")
        await _decide(c, anna, "400", "drop")
        await _decide(c, anna, "500", "replace", instances=_moved(seen))
        await _decide(c, anna, "600", "unsure")

        assert (await _lease(c, boris))["stem"] == "100"
        await _submit(c, boris, "100", "keep")                          # one point differs
        await _submit(c, boris, "200", "keep")                          # agreed
        await _decide(c, boris, "300", "keep")                          # a person more
        q = await _quality(c)
        assert q["checks"] == {"open": 1, "agreed": 1, "disputed": 2, "settled": 0}
        assert _row(q, "anna") == {
            "user_id": anna, "username": "anna", "done": 6, "keep": 1, "edit": 2, "clear": 1,
            "drop": 1, "unsure": 1, "corrected": 0, "checked": 3, "agreed": 1}
        assert _row(q, "boris") == {
            "user_id": boris, "username": "boris", "done": 0, "keep": 0, "edit": 0, "clear": 0,
            "drop": 0, "unsure": 0, "corrected": 0, "checked": 3, "agreed": 1}
        assert [p["username"] for p in q["people"]] == ["anna", "boris"]
        assert q["points"] == [{"k": k, "compared": 2, "differ": int(k == 7)} for k in range(15)]

        ids = [i["id"] for i in (await _disputes(c))["items"]]
        assert (await _settle(c, vera, "second", ids[0])).status_code == 200
        q = await _quality(c)
        assert q["checks"] == {"open": 1, "agreed": 1, "disputed": 1, "settled": 1}
        # Once, although she was overruled and somebody else changed the label.
        assert (_row(q, "anna")["corrected"], _row(q, "vera")["edit"]) == (1, 1)
        assert (_row(q, "boris")["checked"], _row(q, "boris")["corrected"]) == (3, 0)
        assert (await _settle(c, vera, "first", ids[1])).status_code == 200
        assert _row(await _quality(c), "anna")["corrected"] == 1

        # Only what changed the label or dropped the image is a correction.
        for action, corrected in (("keep", 1), ("unsure", 1), ("drop", 2)):
            await _open(c, vera, "200")
            await _decide(c, vera, "200", action, task=None)
            q = await _quality(c)
            assert (_row(q, "anna")["corrected"], _row(q, "vera")["corrected"]) == (corrected, 0), action
            if action != "keep":
                await c.post("/api/undo", json={"dataset": DATASET, "user_id": vera})
        # An answer to a question corrects nobody, and neither does one's own second thought.
        await _decide(c, vera, "600", "clear", task="unsure")
        await _open(c, anna, "100")
        await _decide(c, anna, "100", "clear", task=None)
        q = await _quality(c)
        assert (_row(q, "anna")["corrected"], _row(q, "vera")["corrected"]) == (1, 1)


@pytest.mark.anyio
async def test_a_settled_question_counts_against_the_first_answer(client, env, db):     # noqa: F811
    async with client as c:
        anna, boris, vera = await _team(c)
        await _decide(c, anna, "100", "keep")
        await _lease(c, boris)
        await _decide(c, boris, "100", "unsure", comment="a scarecrow?")
        [item] = (await _disputes(c))["items"]
        await _settle(c, vera, "second", item["id"])
        q = await _quality(c)
        assert (_row(q, "anna")["corrected"], _row(q, "vera")["unsure"]) == (1, 1)
        assert (await _lease(c, anna, task="unsure"))["question"]["text"] == "a scarecrow?"


@pytest.mark.anyio
async def test_reviews_from_before_there_was_an_undo(client, env, db):                  # noqa: F811
    async with client as c:
        anna, boris, _vera = await _team(c)
        db.add_all(Review(dataset=DATASET, stem="100", task="all", user_id=u, action="edit")
                   for u in (anna, boris))
        db.commit()
        q = await _quality(c)
        assert [(p["edit"], p["corrected"]) for p in q["people"]] == [(1, 0), (1, 0)]


@pytest.mark.anyio
async def test_an_image_without_a_file_does_not_hold_up_the_second_looks(client, env, db):      # noqa: F811
    async with client as c:
        anna, boris, _vera = await _team(c)
        await _decide(c, anna, "100", "keep")
        (env / "images" / "100.jpg").unlink()
        assert (await _lease(c, boris))["stem"] == "200"
        assert (await _quality(c))["checks"]["open"] == 0
        PILImage.new("RGB", (640, 640)).save(env / "images" / "100.jpg")
        await c.post("/api/scan", params={"dataset": DATASET})
        assert (await _quality(c))["checks"]["open"] == 1
        assert db.query(Image).filter_by(deleted=True).count() == 0
        assert checks.share(db, DATASET) == 1
