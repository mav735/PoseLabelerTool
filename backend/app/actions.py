import base64
import datetime
import hashlib
import logging
from pathlib import Path

from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert

from app import fswriter, leasing
from app.dataset import KEEP_LIST, file_state, image_dims, printable, read_lists
from app.dataset_paths import image_path
from app.labels import (Keypoint, clamp_box, fit_box, format_instance, parse_rows,
                        write_label_text)
from app.leasing import Refused
from app.models import Image, Lease, Review, User

log = logging.getLogger(__name__)

ACTIONS = ("keep", "drop", "clear", "replace", "edit")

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


def _old_label(before: dict) -> bytes | None:
    return None if before["label"] is None else base64.b64decode(before["label"])


# Columns that an action changes and that undo puts back.
_FLAGS = ("approved", "has_label", "in_bad_labels", "in_model_labeled",
          "flag_score", "flag_reason")


def _put_back(dataset_dir, shard, stem, action, before) -> bool:
    """Undo an action's changes to the files. False: a dropped image is not in
    the trash any more."""
    if action == "drop":
        return fswriter.restore_from_trash(dataset_dir, shard, stem)
    if action != "keep":
        fswriter.put_label(dataset_dir, shard, stem, _old_label(before))
    if KEEP_LIST not in before["lists"]:
        fswriter.remove_keep(dataset_dir, stem)
    return True


def apply_action(session, dataset: str, dataset_dir: Path, stem: str, task: str,
                 user_id: int, action: str, instances=None, now=None) -> None:
    """Carry out one review action and give the image back.

    The rows go to the database first, uncommitted: whatever it objects to then
    comes up before a file is touched. If a file or the commit fails after all,
    the files are put back.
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
    lease = leasing.check_free(session, img, user_id, now)
    if lease is not None:
        lease.released_at = now
    shard = img.shard
    path = image_path(dataset_dir, shard, stem)
    if not path.exists():
        img.deleted = True
        session.commit()
        raise Refused("the file of this image is gone from the dataset")

    try:
        old = new = fswriter.read_label(dataset_dir, shard, stem)
    except OSError as e:
        raise Refused(f"the label file of this image cannot be opened: {e.strerror}") from None
    if action == "clear":
        new = b""
    elif action in ("replace", "edit"):
        width, height = image_dims(path)
        if not width:
            raise Refused("this image cannot be opened, so its label cannot be changed")
        text = instances_to_text(instances, width, height,
                                 (old or b"").decode("utf-8", "surrogateescape"))
        new = text.encode("utf-8", "surrogateescape")
        if old is not None and new.strip() == old.strip():
            new = old             # only the last line ending differs
    before = {**{flag: getattr(img, flag) for flag in _FLAGS},
              "label": None if old is None else base64.b64encode(old).decode(),
              "label_after": _digest(new),
              "lists": {name: [[i, printable(line)] for i, line in lines] for name, lines
                        in fswriter.list_lines(dataset_dir, stem).items()}}
    if action == "drop":
        img.deleted = True
    else:
        img.approved = True
        img.has_label = bool((new or b"").strip())
    session.add(Review(dataset=dataset, stem=stem, task=task, user_id=user_id,
                       action=action, before=before))
    session.flush()
    try:
        if action == "drop":
            if not fswriter.move_to_trash(dataset_dir, shard, stem):
                raise Refused("the file of this image is gone from the dataset")
            fswriter.prune_from_lists(dataset_dir, stem)
        else:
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


def undo_last(session, dataset: str, dataset_dir: Path, task: str, user_id: int,
              lease_id: int | None, now: datetime.datetime,
              lease_timeout: int) -> tuple[Image, int, str]:
    """Take back the user's latest action and lease that image to them again.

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

    lease = leasing.holder(session, img, now)
    if lease is not None and lease.user_id != user_id:
        name = session.get(User, lease.user_id).username
        raise Refused(f"{name} is working on this image now")
    later = session.scalar(
        select(User.username).join(Review, Review.user_id == User.id)
        .where(Review.dataset == dataset, Review.stem == stem, Review.id > review.id,
               Review.undone_at.is_(None)).limit(1))
    if later is not None:
        raise Refused(f"{later} has changed this image since")
    if action != "drop" and img.deleted:
        raise Refused("this image was dropped since")
    # Equal to the old label is fine too: an undo that got no further than the files.
    expected = before["label_after"], _digest(_old_label(before))
    if action not in ("keep", "drop") and _digest(
            fswriter.read_label(dataset_dir, img.shard, stem)) not in expected:
        raise Refused("the label of this image has changed since")

    if action == "drop":
        img.deleted = False
    for flag in _FLAGS if action == "drop" else ("approved", "has_label"):
        setattr(img, flag, before[flag])
    review.undone_at = now
    if lease_id is not None:
        session.execute(update(Lease).where(
            Lease.id == lease_id, Lease.user_id == user_id, Lease.stem != stem,
            Lease.released_at.is_(None)).values(released_at=now))
    if lease is None:
        new_lease = leasing.give(session, img, task, user_id, now, lease_timeout)
    else:
        lease.expires_at = now + datetime.timedelta(seconds=lease_timeout)
        new_lease = lease.id
    session.flush()
    try:
        if (not _put_back(dataset_dir, img.shard, stem, action, before)
                and not image_path(dataset_dir, img.shard, stem).exists()):
            raise Refused("this image is no longer in the trash")
    except FileExistsError as e:
        raise Refused(f"{e} is in the way") from None
    session.commit()
    return img, new_lease, action


def restore_image(session, dataset: str, dataset_dir: Path, stem: str) -> bool:
    """Bring an image back from the trash; False if it is not there."""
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
    last = select(func.max(Review.id)).where(
        Review.dataset == dataset, Review.stem == stem, Review.action == "drop",
        Review.undone_at.is_(None)).scalar_subquery()
    session.execute(update(Review).where(Review.id == last).values(undone_at=func.now())
                    .execution_options(synchronize_session=False))
    session.commit()
    return True
