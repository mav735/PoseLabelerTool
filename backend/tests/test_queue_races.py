"""Several people at once, with everything they can do, on real files."""
import datetime
import random
import threading
import time

import pytest
from PIL import Image as PILImage
from sqlalchemy import func

from app import checks, dedup_queue, leasing
from app.actions import NothingToUndo, _digest, apply_action, open_image, restore_image, undo_last
from app.dataset import read_stem_list, scan
from app.db import make_engine, make_session_factory
from app.fswriter import list_trash
from app.models import Check, DatasetSettings, DedupPair, Image, Lease, Review, User
from tests.conftest import TEST_DB

PEOPLE, IMAGES, TIMEOUT = 8, 60, 180
LOST = ("this image was already reviewed", "this image was already dropped")


def _now():
    return datetime.datetime.now(datetime.timezone.utc)


class Desk:
    """What everybody has on the screen. An image may be there only once, but for
    a second look, which ends as soon as somebody opens the image itself."""

    def __init__(self):
        self.lock, self.open, self.wrong = threading.Lock(), {}, []

    def take(self, user, stem, look=False):
        with self.lock:
            other, is_look = self.open.get(stem, (None, False))
            if other is not None and (look or not is_look):
                self.wrong.append(f"{stem} went to {user}, but {other} has it")
            self.open[stem] = user, look

    def leave(self, user, stem):
        with self.lock:
            if self.open.get(stem, (None,))[0] == user:
                del self.open[stem]


class Person:
    def __init__(self, session, root, user, desk, seed):
        self.s, self.root, self.user, self.desk = session, root, user, desk
        self.rnd = random.Random(seed)
        self.task, self.order = "all", "name"
        self.stem = self.lease = self.look = None

    def args(self, *more):
        return self.s, "ds", self.task, self.user, _now(), TIMEOUT, *more

    def show(self, stem, ahead=True):
        self.stem = stem
        if stem is None:
            return
        lease = self.s.query(Lease).filter(Lease.stem == stem, Lease.user_id == self.user).order_by(
            Lease.id.desc()).first()
        self.lease, self.look = lease.id, lease.check_id is not None
        if self.look and not checks.is_open(self.s, lease.check_id):
            return              # over before it was on the screen
        self.desk.take(self.user, stem, self.look)
        if ahead:
            assert leasing.acquire_ahead(*self.args(self.order)) != stem

    def leave(self):
        """Off the screen before the server hears of it, so that Desk is never late."""
        stem, self.stem = self.stem, None
        if stem is not None:
            self.desk.leave(self.user, stem)
        return stem

    def submit(self, action, task=None):
        stem = self.leave()
        try:
            apply_action(self.s, "ds", self.root, stem, task or self.task, self.user, action, now=_now())
        except leasing.Refused as e:
            self.s.rollback()
            if not self.look or str(e) not in LOST:
                raise

    def next(self):
        self.show(leasing.acquire(*self.args(self.order)))

    def give_back(self):
        self.leave()
        leasing.release(self.s, self.lease, _now())

    def undo(self):
        self.leave()
        try:
            img, _lease, _action = undo_last(self.s, "ds", self.root, self.task, self.user,
                                             self.lease, _now(), TIMEOUT)
        except (NothingToUndo, leasing.Refused):
            self.s.rollback()
            leasing.release(self.s, self.lease, _now())
            return self.next()
        self.show(img.stem)

    def browse(self):
        """Open any image, reviewed or not, and change it."""
        self.give_back()
        stem = str(100 + self.rnd.randrange(IMAGES))
        try:
            open_image(self.s, "ds", self.root, stem, self.user, _now(), TIMEOUT)
        except leasing.Refused:
            self.s.rollback()
        else:
            self.show(stem, ahead=False)
            self.submit(self.rnd.choice(("keep", "clear", "unsure")), leasing.OPEN)
        self.next()

    def nap(self):
        """The laptop sleeps until the lease is over. Then it asks whether the image
        is still there, or just saves."""
        stem = self.leave()
        self.s.query(Lease).filter_by(id=self.lease).update({"expires_at": Lease.leased_at})
        self.s.commit()
        time.sleep(self.rnd.random() / 50)
        if self.rnd.random() < 0.3:
            try:
                apply_action(self.s, "ds", self.root, stem, self.task, self.user, "clear", now=_now())
            except leasing.Refused:
                self.s.rollback()
        elif leasing.heartbeat(self.s, self.lease, _now(), TIMEOUT):
            self.stem = stem
            return self.desk.take(self.user, stem, self.look)
        self.next()

    def duplicates(self):
        self.give_back()
        pair = dedup_queue.next_pair(self.s, self.root, "ds", self.user, _now(), TIMEOUT)
        if pair["id"] is not None:
            try:
                dedup_queue.resolve(self.s, self.root, self.s.get(DedupPair, pair["id"]), self.user,
                                    self.rnd.choice(("delete", "keep")), _now())
            except dedup_queue.PairConflict:
                self.s.rollback()
                dedup_queue.release(self.s, pair["id"], self.user)
        self.next()

    def trash(self):
        for stem in list_trash(self.root)[:1]:
            restore_image(self.s, "ds", self.root, stem)
            self.s.rollback()

    def step(self):
        what = self.rnd.random()
        if what < 0.08:
            self.undo()
        elif what < 0.16:
            self.browse()
        elif what < 0.22:
            assert leasing.heartbeat(self.s, self.lease, _now(), TIMEOUT) or self.look
        elif what < 0.30:
            self.nap()
        elif what < 0.34:
            self.duplicates()
        elif what < 0.38:
            self.trash()
        elif what < 0.40:
            scan(self.s, "ds", self.root)
            leasing.sweep_expired(self.s, _now())
        elif what < 0.46:
            self.give_back()
            self.task, self.order = self.rnd.choice(leasing.TASKS), self.rnd.choice(("name", "disputed"))
            self.next()
        else:
            self.submit(self.rnd.choice(("keep", "keep", "clear", "drop", "unsure")))
            self.next()

    def work(self, steps):
        self.next()
        for _ in range(steps):
            if self.stem is None:
                self.task = self.rnd.choice(leasing.TASKS)
                self.next()
            else:
                self.step()
        # Then finish what is left, also where somebody fell asleep.
        leasing.sweep_expired(self.s, _now())
        while self.stem is not None:
            self.submit("keep")
            self.next()
        for self.task in ("all", "unsure"):
            self.next()
            while self.stem is not None:
                self.submit("keep")
                self.next()


@pytest.mark.parametrize("seed, share", [(0, 0), (1, 0), (2, 0), (3, 0.5), (4, 1), (5, 1)])
def test_nobody_gets_an_image_that_somebody_else_has_open(
        db_session, tmp_path, monkeypatch, seed, share):
    monkeypatch.setattr(checks, "MAX_SHARE", 1)
    (tmp_path / "images").mkdir()
    (tmp_path / "labels").mkdir()
    for n in range(IMAGES):
        PILImage.new("RGB", (8, 8)).save(tmp_path / "images" / f"{100 + n}.jpg")
    (tmp_path / "model_labeled.txt").write_text("".join(f"{100 + n}\n" for n in range(0, IMAGES, 2)))
    (tmp_path / "bad_labels.txt").write_text("".join(f"{100 + n} 0.{n} x\n" for n in range(10, IMAGES, 3)))
    db_session.add_all(User(id=n, username=f"u{n}") for n in range(1, PEOPLE + 1))
    db_session.add(DatasetSettings(dataset="ds", check_share=share))
    db_session.add_all(DedupPair(dataset="ds", keeper_stem=str(100 + n), dup_stem=str(101 + n),
                                 diff=0, pool="all") for n in range(0, IMAGES, 4))
    db_session.commit()
    scan(db_session, "ds", tmp_path)

    engine = make_engine(TEST_DB)
    factory, desk, errors = make_session_factory(engine), Desk(), []

    def one(user):
        with factory() as session:
            try:
                Person(session, tmp_path, user, desk, seed * 100 + user).work(steps=60)
            except Exception as e:
                errors.append(f"{user}: {type(e).__name__}: {e}")

    threads = [threading.Thread(target=one, args=(n,)) for n in range(1, PEOPLE + 1)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=120)
    try:
        assert not any(t.is_alive() for t in threads)
        assert (errors, desk.wrong, desk.open) == ([], [], {})
    finally:
        engine.dispose()

    # Checks from after somebody had gone home.
    for user in range(1, PEOPLE + 1):
        late = Person(db_session, tmp_path, user, desk, 0)
        late.next()
        while late.stem is not None:
            assert late.look
            late.submit("clear")
            late.next()

    # The rows say what the files say, and nothing is left undecided.
    rows = {i.stem: i for i in db_session.query(Image)}
    dropped = {s for s, i in rows.items() if i.deleted}
    kept = {s for s, i in rows.items() if i.approved and not i.deleted}
    assert dropped == set(list_trash(tmp_path))
    assert kept == read_stem_list(tmp_path / "reviewed_keep.txt") - dropped
    assert dropped | kept == set(rows)
    assert not any(i.question for i in rows.values())
    assert db_session.query(Lease).filter(Lease.released_at.is_(None)).count() == 0

    # Nobody decided about an image that had changed since it was handed to them.
    reviews = db_session.query(Review).filter(~Review.second_look).all()
    for mine in reviews:
        since = db_session.query(func.max(Lease.leased_at)).filter(
            Lease.stem == mine.stem, Lease.user_id == mine.user_id, Lease.ahead.is_(False),
            Lease.leased_at < mine.created_at).scalar()
        unseen = [r.id for r in reviews if r.stem == mine.stem and r.user_id != mine.user_id
                  and any(at and since < at < mine.created_at for at in (r.created_at, r.undone_at))]
        assert not unseen, (mine.stem, mine.id, unseen)

    # A second look left no trace, and each of them has come to its end.
    for stem in rows:
        latest = [r for r in reviews if r.stem == stem and not r.undone_at and r.action != "unsure"]
        if latest and stem in kept:
            path = tmp_path / "labels" / f"{stem}.txt"
            label = path.read_bytes() if path.exists() else None
            assert _digest(label) == max(latest, key=lambda r: r.id).before["label_after"]
    assert (db_session.query(Check).count() > 0) == (share > 0)
    for check in db_session.query(Check):
        first = db_session.get(Review, check.review_id)
        given = {x.user_id for x in db_session.query(Lease).filter_by(check_id=check.id)}
        assert first.user_id not in given
        if check.status in ("open", "disputed"):
            assert first.undone_at is None
            assert not [r for r in reviews if r.stem == check.stem and r.id > first.id and not r.undone_at]
        if check.status != "open" and check.answer_id:
            assert db_session.get(Review, check.answer_id).user_id in given
        if check.status == "open":      # everybody has decided about this image before
            assert db_session.query(Review.user_id).distinct().filter(
                Review.stem == check.stem, Review.undone_at.is_(None)).count() == PEOPLE
