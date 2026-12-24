"""Second looks: a share of the decisions is taken again by another person, who
does not know it, and the two answers are compared.

Whoever changes a check holds the lock on its image.
"""
import base64
import datetime
import math
import random

from sqlalchemy import select, update

from app.labels import NUM_KPTS, in_pixels
from app.models import UNSETTLED, Check, DatasetSettings, Image, Lease, Review
from app.oracle import bbox_iou

# The queues whose decisions are looked at again, and that hand out second looks.
QUEUES = ("all", "model")

# No dataset has a larger share of its decisions looked at again.
MAX_SHARE = 0.2

# Less overlap than this is not the same person.
SAME_PERSON = 0.3
# A point is elsewhere when it is off by this part of the longer side of the
# person, and by this many pixels.
FAR, FAR_PX = 0.1, 4


def packed(label: bytes | None) -> str | None:
    return None if label is None else base64.b64encode(label).decode()


def unpacked(label: str | None) -> bytes | None:
    return None if label is None else base64.b64decode(label)


# --- comparing two answers -------------------------------------------------

def _match(first: list, second: list) -> dict[int, int]:
    """One to one, the best overlap first: {place in first: place in second}."""
    overlaps = [(1.0 if a["bbox"] == b["bbox"] else bbox_iou(a["bbox"], b["bbox"]), i, j)
                for i, a in enumerate(first) for j, b in enumerate(second)]
    found, taken = {}, set()
    for overlap, i, j in sorted(overlaps, key=lambda o: -o[0]):
        if overlap >= SAME_PERSON and i not in found and j not in taken:
            found[i] = j
            taken.add(j)
    return found


def compare(first: bytes | None, second: bytes | None, width: int, height: int) -> dict:
    """Where two label files of one image differ.

    `missing` and `extra` are people that only the first or only the second has,
    as places among those that can be read. `points` are those of the people both
    have that differ: `d` is how far apart they are as a share of the person, or
    None if only one of the two has the point. `compared` counts, per keypoint,
    the people both have for whom at least one of the two has the point.
    """
    a, b = (in_pixels((label or b"").decode("utf-8", "surrogateescape"), width, height)
            for label in (first, second))
    found = _match(a, b)
    points, compared = [], [0] * NUM_KPTS
    for i, j in sorted(found.items()):
        side = max(a[i]["bbox"][2:])
        for k, (p, q) in enumerate(zip(a[i]["kpts"], b[j]["kpts"])):
            if not (p[2] or q[2]):
                continue
            compared[k] += 1
            apart = math.dist(p[:2], q[:2]) if p[2] and q[2] else None
            if apart is None or apart > max(FAR * side, FAR_PX):
                points.append({"first": i, "second": j, "k": k,
                               "d": None if apart is None else round(apart / max(side, 1), 4)})
    return {"missing": [i for i in range(len(a)) if i not in found],
            "extra": [j for j in range(len(b)) if j not in found.values()],
            "points": points, "compared": compared}


def judge(action: str, first: bytes | None, second: bytes | None,
          width: int, height: int) -> tuple[str, dict]:
    """The status of a check after this second answer, and how the two compare."""
    if action in ("drop", "unsure"):        # says nothing about any person
        return "disputed", compare(None, None, width, height)
    result = compare(first, second, width, height)
    differ = result["missing"] or result["extra"] or result["points"]
    return "disputed" if differ else "agreed", result


# --- the life of a check ---------------------------------------------------

def share(session, dataset: str) -> float:
    return session.scalar(select(DatasetSettings.check_share).where(
        DatasetSettings.dataset == dataset)) or 0.0


def drawn(session, dataset: str) -> bool:
    """Whether the decision that is just being taken gets a second look."""
    chance = random.random()
    return chance < MAX_SHARE and chance < share(session, dataset)     # most need no query


def for_others(user_id: int):
    """The images this user may take a second look at: there is an open check, and
    they have never decided about them, nor looked at them for another check."""
    # Somebody who works alone can have thousands of their own waiting. They are told
    # by the first of the two, which is fast whatever plan Postgres makes of it.
    first = (select(Review.user_id).where(Review.id == Check.review_id)
             .correlate(Check).scalar_subquery())
    own = (select(Review.id).where(
        Review.dataset == Check.dataset, Review.stem == Check.stem,
        Review.user_id == user_id, Review.undone_at.is_(None))
        .limit(1).correlate(Check).scalar_subquery())
    return [Check.status == "open", Image.deleted.is_(False), first != user_id, own.is_(None)]


def is_open(session, check_id: int) -> bool:
    return session.scalar(select(Check.status).where(Check.id == check_id)) == "open"


def _unsettled(img: Image):
    return select(Check.id).where(Check.dataset == img.dataset, Check.stem == img.stem, UNSETTLED)


def open_on(session, img: Image) -> int | None:
    """The id of the open check of a locked image."""
    return session.scalar(_unsettled(img).where(Check.status == "open").with_for_update())


def void(session, img: Image, now: datetime.datetime) -> None:
    """End the unsettled check of a locked image, because something was decided
    about the image itself. Whoever is taking the second look loses it."""
    check_id = session.scalar(_unsettled(img))
    if check_id is None:
        return
    session.execute(update(Lease).where(
        Lease.dataset == img.dataset, Lease.stem == img.stem, Lease.released_at.is_(None),
        Lease.check_id == check_id).values(released_at=now))
    session.execute(update(Check).where(Check.id == check_id).values(status="void"))


def reopen(check: Check) -> None:
    """The second look is to be taken again."""
    check.status = "open"
    check.answer_id = check.second_label = check.result = None


def decision_undone(session, img: Image, review: Review, now: datetime.datetime) -> None:
    """A check that this review settled is disputed again. One that asked for a
    second look at it is void."""
    settled = session.execute(update(Check).where(
        Check.dataset == img.dataset, Check.stem == img.stem, Check.settled_by == review.id)
        .values(status="disputed", settled_by=None)).rowcount
    if not settled:
        void(session, img, now)
