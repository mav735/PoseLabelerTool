import datetime
import hashlib
import logging
from pathlib import Path

from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert

from app import checks, fswriter, leasing
from app.checks import packed, unpacked
from app.dataset import KEEP_LIST, file_state, image_dims, printable, read_lists
from app.dataset_paths import image_path
from app.labels import (Keypoint, clamp_box, fit_box, format_instance, parse_rows,
                        write_label_text)
from app.leasing import Refused
from app.models import Check, Image, Lease, Review, User
from app.payloads import label_version

log = logging.getLogger(__name__)

ACTIONS = ("keep", "drop", "clear", "replace", "edit", "unsure")

# How far (normalized) a value may be from the one in the file and still be the
# same: the browser converts to pixels and back.
_SAME = 1e-6


class UnknownImage(LookupError):
    """No Image row for (dataset, stem), so the shard cannot be resolved."""


class NothingToUndo(LookupError):
    pass


def _untouched(row, kpts, box, width, height) -> bool:
    old = row.inst
    pairs = [(a, b) for k, o in zip(kpts, old.kpts)
             for a, b in ((k.x / width, o.x), (k.y / height, o.y))]
    if box is not None:
        x1, y1, x2, y2 = box
        pairs += [((x1 + x2) / 2 / width, old.cx), ((y1 + y2) / 2 / height, old.cy),
                  ((x2 - x1) / width, old.w), ((y2 - y1) / height, old.h)]
    return (all(k.v == o.v for k, o in zip(kpts, old.kpts))
            and all(abs(a - b) <= _SAME for a, b in pairs))


def instances_to_text(instances, width, height, old_text: str = "") -> str:
    """Write instances (in PIXEL coordinates) back out as a YOLO label file.

    `payloads.label_payload` hands out NORMALIZED (0-1) keypoints instead --
    the two sides deliberately differ; the frontend converts between them.

    An instance whose `src` row in `old_text` says the same is copied from
    there byte for byte, so that saving one person never alters another. The
    exception is a row that would make the trainer drop the whole image.
    """
    rows = parse_rows(old_text)
    lines = []
    for inst in instances:
        kpts = [Keypoint(float(x), float(y), int(v)) for x, y, v in inst["kpts"]]
        box, src = inst.get("box"), inst.get("src")
        row = rows[src] if src is not None and 0 <= src < len(rows) else None
        if row is not None and row.inst is None:
            row = None
        if row is not None and _untouched(row, kpts, box, width, height):
            if row.intact:
                lines.append(row.raw.rstrip("\n"))
                continue
            i = row.inst
            box = ((i.cx - i.w / 2) * width, (i.cy - i.h / 2) * height,
                   (i.cx + i.w / 2) * width, (i.cy + i.h / 2) * height)
        kpts = [Keypoint(min(max(k.x, 0.0), width), min(max(k.y, 0.0), height), k.v)
                for k in kpts]
        if box is not None:
            box = clamp_box(box, width, height)
        else:
            box = fit_box([k.x for k in kpts if k.v > 0], [k.y for k in kpts if k.v > 0],
                          width, height)
        if box is None:
            continue
        lines.append(format_instance(box, kpts, width, height, row.cls if row else "0"))
    return write_label_text(lines)


def _digest(data: bytes | None) -> str | None:
    return None if data is None else hashlib.sha256(data).hexdigest()


# Columns that an action changes and that undo puts back.
_FLAGS = ("approved", "has_label", "in_bad_labels", "in_model_labeled",
          "flag_score", "flag_reason")


def _set_question(img: Image, text=None, user_id=None, at=None) -> None:
    img.question, img.asked_by, img.asked_at = text, user_id, at


def _question_back(img: Image, before: dict) -> None:
    # .get: actions from before there were questions do not mention them.
    at = before.get("asked_at")
    _set_question(img, before.get("question"), before.get("asked_by"),
                  at and datetime.datetime.fromisoformat(at))


def _put_back(dataset_dir, shard, stem, action, before) -> bool:
    """Undo an action's changes to the files. False: a dropped image is not in
    the trash any more."""
    if action == "unsure":
        return True
    if action == "drop":
        return fswriter.restore_from_trash(dataset_dir, shard, stem)
    if action != "keep":
        fswriter.put_label(dataset_dir, shard, stem, unpacked(before["label"]))
    if KEEP_LIST not in before["lists"]:
        fswriter.remove_keep(dataset_dir, stem)
    return True


def _file_of(session, dataset_dir: Path, img: Image) -> Path:
    path = image_path(dataset_dir, img.shard, img.stem)
    if not path.exists():
        img.deleted = True
        session.commit()
        raise Refused("the file of this image is gone from the dataset")
    return path


def open_image(session, dataset: str, dataset_dir: Path, stem: str, user_id: int,
               now: datetime.datetime, lease_timeout: int) -> tuple[Image, int]:
    """Lease one particular image, also one that was reviewed or has a question.

    Returns the image and the lease id.
    """
    img = leasing.lock_image(session, dataset, stem)
    if img is None:
        raise UnknownImage(f"unknown image: {dataset}/{stem}")
    if img.deleted:
        raise Refused("this image was already dropped")
    lease = leasing.own_lease(session, img, user_id, now)
    _file_of(session, dataset_dir, img)
    if lease is None:
        lease_id = leasing.give(session, img, leasing.OPEN, user_id, now, lease_timeout)
    else:
        lease_id = leasing.pass_on(session, lease, leasing.OPEN, now, lease_timeout)
    session.commit()
    return img, lease_id


def _read_label(dataset_dir: Path, img: Image) -> bytes | None:
    try:
        return fswriter.read_label(dataset_dir, img.shard, img.stem)
    except OSError as e:
        raise Refused(f"the label file of this image cannot be opened: {e.strerror}") from None


def _changed_label(path: Path, old: bytes | None, action: str, instances) -> bytes | None:
    """What a label file that was `old` is after this action."""
    if action == "clear":
        return b""
    if action not in ("replace", "edit"):
        return old
    width, height = image_dims(path)
    if not width:
        raise Refused("this image cannot be opened, so its label cannot be changed")
    text = instances_to_text(instances, width, height,
                             (old or b"").decode("utf-8", "surrogateescape"))
    new = text.encode("utf-8", "surrogateescape")
    # Only the last line ending differs.
    return old if old is not None and new.strip() == old.strip() else new


def apply_action(session, dataset: str, dataset_dir: Path, stem: str, task: str,
                 user_id: int, action: str, instances=None, now=None,
                 comment: str = "", version: str | None = None) -> None:
    """Carry out one review action and give the image back.

    "unsure" leaves a question for others and nothing else; any other action
    settles the question there was. Only a drop goes through if the label is not
    the `version` that the user has seen.

    If the user was given the image for a second look, nothing of that happens:
    the answer is only compared with what the image is now.
    """
    if action not in ACTIONS:
        raise ValueError(f"unknown action: {action}")
    if action in ("replace", "edit") and instances is None:
        raise ValueError(f"{action} needs instances")
    now = now or datetime.datetime.now(datetime.timezone.utc)
    img = leasing.lock_image(session, dataset, stem)
    if img is None:
        # No row means no shard. Falling back to "" would write
        # labels/{stem}.txt at the flat root of a directory that mirrors a
        # remote repository 1:1 -- and write_label creates its parent, so the
        # stray file would appear rather than the write failing. Every caller
        # has a row; demand it instead of guessing.
        raise UnknownImage(f"unknown image: {dataset}/{stem}")
    lease = leasing.check_free(session, img, user_id, now, task)
    if lease is not None:
        lease.released_at = now
    path = _file_of(session, dataset_dir, img)
    old = _read_label(dataset_dir, img)
    review = Review(dataset=dataset, stem=stem, task=task, user_id=user_id, action=action,
                    comment=comment if action == "unsure" else None)
    if lease is not None and lease.check_id is not None:
        _answer(session, lease.check_id, review, path, old, instances)
        return
    if version not in (None, label_version(old)) and action != "drop":
        raise Refused("the label of this image has changed since you opened it: open it again")
    look_again = (task in checks.QUEUES and action not in ("drop", "unsure")
                  and leasing.is_waiting(img, task) and checks.drawn(session, dataset))
    checks.void(session, img, now)
    _carry_out(session, dataset_dir, img, review, path, old,
               _changed_label(path, old, action, instances), now, look_again=look_again)


def _answer(session, check_id: int, review: Review, path: Path, current: bytes | None,
            instances) -> None:
    """Take down a second look at an image whose label file is `current` now."""
    check = session.get(Check, check_id, with_for_update=True, populate_existing=True)
    shown = unpacked(session.get(Review, check.review_id).before["label"])
    answer = _changed_label(path, shown, review.action, instances)
    review.second_look, review.before = True, {}        # it changes nothing
    session.add(review)
    session.flush()
    check.answer_id, check.second_label = review.id, packed(answer)
    check.status, check.result = checks.judge(review.action, current, answer, *image_dims(path))
    session.commit()


def _carry_out(session, dataset_dir: Path, img: Image, review: Review, path: Path,
               old: bytes | None, new: bytes | None, now: datetime.datetime, *,
               look_again: bool = False, settles: Check | None = None) -> None:
    """Make the decision in `review` about a locked image. Its label file is `old`
    and becomes `new`.

    The rows go to the database first, uncommitted: whatever it objects to then
    comes up before a file is touched. If a file or the commit fails after all,
    the files are put back.
    """
    dataset, shard, stem, action = img.dataset, img.shard, img.stem, review.action
    before = {**{flag: getattr(img, flag) for flag in _FLAGS},
              "question": img.question, "asked_by": img.asked_by,
              "asked_at": img.asked_at and img.asked_at.isoformat(),
              "label": packed(old),
              "label_after": _digest(new),
              "lists": {name: [[i, printable(line)] for i, line in lines] for name, lines
                        in fswriter.list_lines(dataset_dir, stem).items()}}
    if action == "unsure":
        _set_question(img, review.comment, review.user_id, now)
    else:
        _set_question(img)
    if action == "drop":
        img.deleted = True
    elif action != "unsure":
        img.approved = True
        img.has_label = bool((new or b"").strip())
    review.before = before
    session.add(review)
    session.flush()
    if look_again:
        session.add(Check(dataset=dataset, stem=stem, review_id=review.id))
    if settles is not None:
        settles.status, settles.settled_by = "settled", review.id
    session.flush()
    try:
        if action == "drop":
            if not fswriter.move_to_trash(dataset_dir, shard, stem):
                raise Refused("the file of this image is gone from the dataset")
            fswriter.prune_from_lists(dataset_dir, stem)
        elif action != "unsure":
            fswriter.put_label(dataset_dir, shard, stem, new)
            fswriter.append_keep(dataset_dir, stem)
        session.commit()
    except Exception:
        session.rollback()
        try:
            if action != "drop" or not path.exists():
                _put_back(dataset_dir, shard, stem, action, before)
        except Exception:
            log.exception("could not put %s/%s back after a failed %s", dataset, stem, action)
        raise


def settle(session, dataset_dir: Path, check_id: int, user_id: int, choice: str,
           now: datetime.datetime) -> None:
    """Decide which of two answers that differ is right.

    Either choice is an ordinary decision about the image, and can be undone like
    one: "first" keeps it as it is, "second" makes it what the second person said.
    """
    check = session.get(Check, check_id)
    img = leasing.lock_image(session, check.dataset, check.stem)
    lease = leasing.own_lease(session, img, user_id, now)
    session.refresh(check, with_for_update=True)
    if check.status != "disputed":
        raise Refused("this was settled already, or the image has changed since")
    if img.deleted:
        raise Refused("this image was already dropped")
    if lease is not None:       # their own, in another tab
        lease.released_at = now
    path = _file_of(session, dataset_dir, img)
    old = new = _read_label(dataset_dir, img)
    action, comment = "keep", None
    if choice == "second":
        answer = session.get(Review, check.answer_id)
        action, comment = answer.action, answer.comment
        if action not in ("drop", "unsure"):
            # To keep what was there before the first answer is a change now.
            action, new = "clear" if action == "clear" else "edit", unpacked(check.second_label)
    review = Review(dataset=img.dataset, stem=img.stem, task=leasing.OPEN, user_id=user_id,
                    action=action, comment=comment)
    _carry_out(session, dataset_dir, img, review, path, old, new, now, settles=check)


def undo_last(session, dataset: str, dataset_dir: Path, task: str, user_id: int,
              lease_id: int | None, now: datetime.datetime,
              lease_timeout: int) -> tuple[Image, int, str]:
    """Take back the user's latest action and lease that image to them again. If
    it was a second look, they are to take that again.

    Returns the image, the new lease id and the action.
    """
    review = session.scalars(
        select(Review).where(Review.dataset == dataset, Review.user_id == user_id,
                             Review.undone_at.is_(None),
                             func.jsonb_typeof(Review.before) == "object")
        .order_by(Review.id.desc()).limit(1)).first()
    img = leasing.lock_image(session, dataset, review.stem) if review else None
    if img is None:
        raise NothingToUndo
    session.refresh(review)
    if review.undone_at is not None:
        raise Refused("this action was already undone")
    before, action, stem = review.before, review.action, review.stem

    lease = leasing.own_lease(session, img, user_id, now)
    if review.second_look:
        return img, _undo_answer(session, img, review, task, lease, lease_id, now,
                                 lease_timeout), action
    _refuse_if_changed(session, review)
    if action != "drop" and img.deleted:
        raise Refused("this image was dropped since")
    # Equal to the old label is fine too: an undo that got no further than the files.
    expected = before["label_after"], _digest(unpacked(before["label"]))
    if action not in ("keep", "drop", "unsure") and _digest(
            fswriter.read_label(dataset_dir, img.shard, stem)) not in expected:
        raise Refused("the label of this image has changed since")

    if action == "drop":
        img.deleted = False
    changed = {"drop": _FLAGS, "unsure": ()}.get(action, ("approved", "has_label"))
    for flag in changed:
        setattr(img, flag, before[flag])
    _question_back(img, before)
    review.undone_at = func.now()
    new_lease = _swap_lease(session, img, task, user_id, lease, lease_id, now, lease_timeout)
    checks.decision_undone(session, img, review, now)
    try:
        if (not _put_back(dataset_dir, img.shard, stem, action, before)
                and not image_path(dataset_dir, img.shard, stem).exists()):
            raise Refused("this image is no longer in the trash")
    except FileExistsError as e:
        raise Refused(f"{e} is in the way") from None
    session.commit()
    return img, new_lease, action


def _refuse_if_changed(session, review: Review) -> None:
    later = session.scalar(
        select(User.username).join(Review, Review.user_id == User.id)
        .where(Review.dataset == review.dataset, Review.stem == review.stem, ~Review.second_look,
               Review.id > review.id, Review.undone_at.is_(None)).limit(1))
    if later is not None:
        raise Refused(f"{later} has changed this image since")


def _undo_answer(session, img: Image, review: Review, task: str, own: Lease | None,
                 open_id: int | None, now: datetime.datetime, lease_timeout: int) -> int:
    """Give a second look back to the one who took it, while the decision it is
    about is still the latest. Returns the new lease id."""
    if task == leasing.OPEN:
        # From the gallery the same image can be open as it is now. Two screens of
        # that kind with different labels could not be told apart.
        raise Refused("your latest action was in a queue: undo it there")
    check = session.scalars(select(Check).where(Check.answer_id == review.id)
                            .with_for_update()).one()
    first = session.get(Review, check.review_id, populate_existing=True)
    if first.undone_at is not None:
        raise Refused(f"{session.get(User, first.user_id).username} has changed this image since")
    _refuse_if_changed(session, first)
    if img.deleted:
        raise Refused("this image was dropped since")
    checks.reopen(check)
    review.undone_at = func.now()
    new_lease = _swap_lease(session, img, task, review.user_id, own, open_id, now,
                            lease_timeout, check.id)
    session.commit()
    return new_lease


def _swap_lease(session, img: Image, task: str, user_id: int, own: Lease | None,
                open_id: int | None, now: datetime.datetime, lease_timeout: int,
                check_id: int | None = None) -> int:
    """Lease the image of an undone action to the user, in place of what they have
    open now, `open_id`. `own` is their lease on that very image, if any."""
    if open_id is not None:
        session.execute(update(Lease).where(
            Lease.id == open_id, Lease.user_id == user_id, Lease.stem != img.stem,
            Lease.released_at.is_(None)).values(released_at=now))
    if own is not None:         # in another tab, which shows the image as it was
        own.released_at = now
    session.flush()
    return leasing.give(session, img, task, user_id, now, lease_timeout, check_id=check_id)


def restore_image(session, dataset: str, dataset_dir: Path, stem: str) -> bool:
    """Bring an image back from the trash; False if it is not there."""
    now = datetime.datetime.now(datetime.timezone.utc)
    img = leasing.lock_image(session, dataset, stem)
    shard = fswriter.find_in_trash(dataset_dir, stem, img.shard if img else "")
    if shard is None:
        return False
    if img is not None and image_path(dataset_dir, img.shard, stem).exists():
        raise Refused("an image with this name is already in the dataset")
    if img is None:
        # Trashed before this database existed.
        session.execute(insert(Image).values(dataset=dataset, stem=stem, shard=shard)
                        .on_conflict_do_nothing())
        img = leasing.lock_image(session, dataset, stem)
    try:
        fswriter.restore_from_trash(dataset_dir, shard, stem)
    except FileExistsError as e:
        raise Refused(f"{e} is in the way") from None
    state, _problem = file_state(dataset_dir, shard, stem, read_lists(dataset_dir))
    img.width, img.height = image_dims(image_path(dataset_dir, shard, stem))
    for column, value in state.items():
        setattr(img, column, value)
    # That undoes the drop, whoever dropped it.
    drop = session.scalars(
        select(Review).where(Review.dataset == dataset, Review.stem == stem, ~Review.second_look,
                             Review.action == "drop", Review.undone_at.is_(None))
        .order_by(Review.id.desc()).limit(1)).first()
    if drop is not None:
        drop.undone_at = func.now()
        if img.question is None:        # it has one if it went as a duplicate
            _question_back(img, drop.before or {})
        checks.decision_undone(session, img, drop, now)
    else:
        checks.void(session, img, now)
    session.commit()
    return True
