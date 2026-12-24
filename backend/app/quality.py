"""How well people agree about a dataset: the numbers of the Quality screen, and
the second looks that somebody has to settle."""
import hashlib
from collections import Counter, defaultdict
from pathlib import Path
from typing import Literal

from sqlalchemy import case, func, or_, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import aliased

from app import checks, fswriter
from app.dataset import image_dims
from app.dataset_paths import image_path
from app.labels import NUM_KPTS, parse_rows
from app.models import Check, DatasetSettings, Image, Review, User
from app.payloads import instances

# The checks with an answer that counts. "void" ones are about a decision that is gone.
Finished = Literal["agreed", "disputed", "settled"]
_FINISHED = Check.status.in_(("agreed", "disputed", "settled"))

# An image that has vanished can be neither looked at nor settled.
_THERE = or_(Check.status.in_(("agreed", "settled")), Image.deleted.is_(False))

_NO_LABEL = hashlib.sha256(b"").hexdigest()

_first, _second = aliased(Review), aliased(Review)


def _checks(dataset: str, *columns):
    return (select(*columns).select_from(Check)
            .join(Image, (Image.dataset == Check.dataset) & (Image.stem == Check.stem))
            .where(Check.dataset == dataset, _THERE))


def _answered(dataset: str, *columns):
    return (_checks(dataset, *columns).join(_first, _first.id == Check.review_id)
            .join(_second, _second.id == Check.answer_id))


def set_share(session, dataset: str, share: float) -> None:
    session.execute(insert(DatasetSettings).values(dataset=dataset, check_share=share)
                    .on_conflict_do_update(index_elements=[DatasetSettings.dataset],
                                           set_={"check_share": share}))
    session.commit()


def overview(session, dataset: str) -> dict:
    counts = dict(session.execute(
        _checks(dataset, Check.status, func.count()).group_by(Check.status)).all())
    done, corrected = _decisions(session, dataset)
    checked, agreed, compared, differ = Counter(), Counter(), Counter(), Counter()
    settled = aliased(Review)
    for stem, first, second, status, result, settling in session.execute(
            _answered(dataset, Check.stem, _first.user_id, _second.user_id, Check.status,
                      Check.result, settled.action)
            .outerjoin(settled, settled.id == Check.settled_by).where(_FINISHED)):
        checked.update((first, second))
        if status == "agreed":
            agreed.update((first, second))
        if status == "settled" and settling != "keep":      # for the second answer
            corrected[first].add(stem)
        compared.update(dict(enumerate(result["compared"])))
        differ.update(point["k"] for point in result["points"])
    users = session.execute(select(User.id, User.username).where(
        User.id.in_({*done, *checked})).order_by(User.username))
    return {
        "share": checks.share(session, dataset),
        "checks": {status: counts.get(status, 0)
                   for status in ("open", "agreed", "disputed", "settled")},
        "people": [{"user_id": user, "username": name, "done": done[user].total(),
                    **{action: done[user][action]
                       for action in ("keep", "edit", "clear", "drop", "unsure")},
                    "corrected": len(corrected[user]), "checked": checked[user],
                    "agreed": agreed[user]} for user, name in users],
        "points": [{"k": k, "compared": compared[k], "differ": differ[k]}
                   for k in range(NUM_KPTS)]}


def _decisions(session, dataset: str) -> tuple[dict[int, Counter], dict[int, set]]:
    """What everybody has decided, {user: {action: how many}}, and which of these
    images somebody else decided about later, changing the label or dropping them.
    A question is not something that can be corrected.

    Not a join of the reviews with themselves: as long as Postgres has no
    statistics, its plan for that takes minutes.
    """
    # No label file is as good as an empty one.
    label = func.decode(func.coalesce(Review.before["label"].astext, ""), "base64")
    after = func.coalesce(Review.before["label_after"].astext, _NO_LABEL)
    changed = case((Review.action == "drop", True),
                   (Review.action.in_(("edit", "replace", "clear")),
                    func.encode(func.sha256(label), "hex") != after), else_=False)
    done, corrected, by = defaultdict(Counter), defaultdict(set), defaultdict(set)
    for stem, user, action, is_changed in session.execute(
            select(Review.stem, Review.user_id, Review.action, changed)
            .where(Review.dataset == dataset, Review.undone_at.is_(None), ~Review.second_look)
            .order_by(Review.id)):
        action = "edit" if action == "replace" else action
        done[user][action] += 1
        if is_changed:
            for other in by[stem] - {user}:
                corrected[other].add(stem)
        if action != "unsure":
            by[stem].add(user)
    return done, corrected


def answered(session, dataset: str, status: Finished, offset: int, limit: int) -> dict:
    """The checks in this state, oldest first."""
    names = aliased(User), aliased(User)
    rows = session.execute(
        _answered(dataset, Check.id, Check.stem, names[0].username.label("first"),
                  names[1].username.label("second"), _second.created_at)
        .join(names[0], names[0].id == _first.user_id)
        .join(names[1], names[1].id == _second.user_id)
        .where(Check.status == status).order_by(Check.id).offset(offset).limit(limit))
    total = session.scalar(_checks(dataset, func.count()).where(Check.status == status))
    return {"total": total, "items": [
        {"id": r.id, "stem": r.stem, "first": r.first, "second": r.second,
         "answered_at": r.created_at.isoformat()} for r in rows]}


def info(session, dataset_dir: Path, check: Check) -> dict:
    """Both answers of a check, side by side."""
    img = session.get(Image, (check.dataset, check.stem))
    first, second = (session.get(Review, id) for id in (check.review_id, check.answer_id))
    if check.settled_by is None:
        label = fswriter.read_label(dataset_dir, img.shard, img.stem)
    else:
        label = checks.unpacked(session.get(Review, check.settled_by).before["label"])
    other = checks.unpacked(check.second_label)
    width, height = image_dims(image_path(dataset_dir, img.shard, img.stem))
    # Not what is stored: the file may have been changed from outside since, and
    # the result refers to people by their place in it.
    _status, result = checks.judge(second.action, label, other, width, height)
    return {"id": check.id, "stem": check.stem, "width": width, "height": height,
            "status": check.status, "first": _side(session, first, label),
            "second": _side(session, second, other),
            "result": {name: result[name] for name in ("missing", "extra", "points")}}


def _side(session, review: Review, label: bytes | None) -> dict:
    text = (label or b"").decode("utf-8", "surrogateescape")
    return {"user": session.get(User, review.user_id).username, "action": review.action,
            "instances": instances(parse_rows(text)), "comment": review.comment or ""}
