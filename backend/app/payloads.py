import hashlib

from sqlalchemy.orm import object_session

from app.checks import unpacked
from app.dataset import image_dims
from app.dataset_paths import image_path, label_path
from app.labels import describe, parse_rows
from app.models import User


# The columns of an image that the browser hears of; a review keeps them, too.
_SHOWN = ("approved", "in_bad_labels", "in_model_labeled", "flag_score", "flag_reason")


def question(img) -> dict | None:
    if img.question is None:
        return None
    asked_by = object_session(img).get(User, img.asked_by)
    return {"text": img.question, "user": asked_by.username, "at": img.asked_at.isoformat()}


def label_version(data: bytes | None) -> str:
    """Tells one state of a label file from another; None is no file at all."""
    return "none" if data is None else hashlib.sha256(data).hexdigest()


def instances(rows: list) -> list[dict]:
    """The people of a parsed label file; `src` is the row each of them is in."""
    return [{"cx": i.cx, "cy": i.cy, "w": i.w, "h": i.h, "src": src,
             "kpts": [[k.x, k.y, k.v] for k in i.kpts]}
            for src, i in enumerate(row.inst for row in rows) if i is not None]


def label_payload(dataset_dir, img, before: dict | None = None) -> dict:
    """Build the lease/image payload for one Image row.

    With the `before` of a review it describes the image as it was then, in the
    very same form: whoever takes a second look must not see that it is one.

    Keypoints (and box fields) come straight from the YOLO label file, so
    they are NORMALIZED (0-1) here. `/api/submit` expects pixel coordinates
    instead (see `actions.instances_to_text`) -- the frontend converts.

    A label that cannot be read is reported, never raised: the payload of the
    next image travels in the answer to a submit that has already been saved.
    """
    w, h = image_dims(image_path(dataset_dir, img.shard, img.stem))
    unreadable = None
    if before is not None:
        data = unpacked(before["label"])
        flags, asked = before, None         # no image with a question gets a second look
    else:
        flags = {name: getattr(img, name) for name in _SHOWN}
        asked = question(img)
        try:
            data = label_path(dataset_dir, img.shard, img.stem).read_bytes()
        except FileNotFoundError:
            data = None
        except OSError as e:
            data, unreadable = None, f"the label file cannot be opened: {e.strerror}"
    rows = parse_rows((data or b"").decode("utf-8", "surrogateescape"))
    return {
        "stem": img.stem, "width": w, "height": h, "version": label_version(data),
        "instances": instances(rows),
        "label_error": unreadable or describe(rows, readable=False),
        "label_warning": describe(rows, readable=True),
        "flag": ({"score": flags["flag_score"], "reason": flags["flag_reason"] or ""}
                 if flags["in_bad_labels"] else None),
        "prelabeled": flags["in_model_labeled"] and not flags["approved"],
        "question": asked,
    }
