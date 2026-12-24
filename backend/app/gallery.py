"""The gallery: pages of images with their labels and what was decided about them."""
import datetime
import io
from pathlib import Path
from typing import Literal

from PIL import Image as PILImage, ImageOps
from sqlalchemy import case, func, select, true
from sqlalchemy.orm import aliased

from app.dataset_paths import label_path, trash_image_path, trash_label_path
from app.labels import parse_rows
from app.models import Image, Lease, Review, User
from app.payloads import instances

THUMB_SIDE = 320

Status = Literal["", "todo", "reviewed", "unsure", "dropped"]
Sort = Literal["name", "recent", "disputed"]

# An image that vanished keeps its question; there is nothing left to ask about.
_STATUS = case((Image.deleted.is_(True), "dropped"), (Image.question.is_not(None), "unsure"),
               (Image.approved.is_(True), "reviewed"), else_="todo")


def _standing(dataset: str):
    """The latest decision about an image that was not undone. A second look is none.

    Looked up image by image, through ix_reviews_standing. A join with the latest
    decisions of the whole dataset is sometimes faster, but as long as Postgres has
    no statistics, after a scan or a restore, its plan for that takes up to 30 s.
    """
    return (select(Review.id, Review.user_id, Review.action, Review.created_at)
            .where(Review.dataset == dataset, Review.stem == Image.stem,
                   Review.undone_at.is_(None), ~Review.second_look)
            .order_by(Review.id.desc()).limit(1).correlate(Image).lateral())


def page(session, dataset_dir: Path, dataset: str, now: datetime.datetime, *,
         status: Status = "", user_id: int | None = None, action: str = "", q: str = "",
         sort: Sort = "name", offset: int = 0, limit: int = 60) -> dict:
    last = _standing(dataset)
    where = [Image.dataset == dataset,
             _STATUS == status if status else Image.deleted.is_(False)]
    decision = []
    if user_id is not None:
        decision.append(last.c.user_id == user_id)
    if action:
        decision.append(last.c.action == action)
    if q:
        where.append(Image.stem.icontains(q, autoescape=True))
    first = {"name": [], "recent": [last.c.id.desc().nulls_last()],
             "disputed": [Image.flag_score.desc().nulls_last()]}[sort]
    asker, decider, holder = aliased(User), aliased(User), aliased(User)
    rows = session.execute(
        select(Image, _STATUS.label("status"), asker.username.label("asker"),
               decider.username.label("decider"), last.c.action, last.c.created_at,
               holder.username.label("holder"))
        .select_from(Image).outerjoin(last, true())
        .outerjoin(asker, asker.id == Image.asked_by)
        .outerjoin(decider, decider.id == last.c.user_id)
        .outerjoin(Lease, (Lease.dataset == Image.dataset) & (Lease.stem == Image.stem)
                   & Lease.released_at.is_(None) & Lease.ahead.is_(False)
                   & Lease.check_id.is_(None)       # keeps nobody from opening it
                   & (Lease.expires_at >= now))
        .outerjoin(holder, holder.id == Lease.user_id)
        .where(*where, *decision).order_by(*first, Image.stem).offset(offset).limit(limit)).all()
    count = select(func.count()).select_from(Image).where(*where)
    if decision:
        count = count.join(last, true()).where(*decision)
    total = session.scalar(count)
    return {"total": total, "items": [_item(dataset_dir, row) for row in rows]}


def _item(dataset_dir: Path, row) -> dict:
    img = row.Image
    return {
        "stem": img.stem, "status": row.status,
        # A dropped image can also have been purged, or its file has vanished.
        "in_trash": img.deleted and trash_image_path(dataset_dir, img.shard, img.stem).exists(),
        "prelabeled": img.in_model_labeled and not img.approved,
        "instances": _instances(dataset_dir, img), "score": img.flag_score,
        "question": None if img.question is None else {
            "text": img.question, "user": row.asker, "at": img.asked_at.isoformat()},
        "last": None if row.action is None else {
            "user": row.decider, "action": row.action, "at": row.created_at.isoformat()},
        "open_by": row.holder,
    }


def _instances(dataset_dir: Path, img: Image) -> list:
    """As in the lease payload. No label and one that cannot be read look the
    same here; the review screen tells them apart."""
    path = (trash_label_path if img.deleted else label_path)(dataset_dir, img.shard, img.stem)
    try:
        text = path.read_bytes().decode("utf-8", "surrogateescape")
    except OSError:
        return []
    return instances(parse_rows(text))


def reviewers(session, dataset: str) -> list:
    """Everybody with a decision in this dataset that still stands, by name."""
    decided = select(Review.user_id).where(Review.dataset == dataset, Review.undone_at.is_(None),
                                           ~Review.second_look)
    return [{"user_id": user.id, "username": user.username} for user in session.scalars(
        select(User).where(User.id.in_(decided)).order_by(User.username))]


def thumbnail(path: Path) -> bytes | None:
    """A small JPEG of the image, turned the way it is shown; None if it cannot be read."""
    out = io.BytesIO()
    try:
        with PILImage.open(path) as im:
            im.thumbnail((THUMB_SIDE, THUMB_SIDE))
            ImageOps.exif_transpose(im).convert("RGB").save(out, "JPEG", quality=80)
    except Exception:       # whatever a broken file makes the decoder raise
        return None
    return out.getvalue()
