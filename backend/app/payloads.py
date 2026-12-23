from app.dataset import image_dims
from app.dataset_paths import image_path, label_path
from app.labels import describe, parse_rows


def label_payload(dataset_dir, img) -> dict:
    """Build the lease/image payload for one Image row.

    Keypoints (and box fields) come straight from the YOLO label file, so
    they are NORMALIZED (0-1) here. `/api/submit` expects pixel coordinates
    instead (see `actions.instances_to_text`) -- the frontend converts.

    A label that cannot be read is reported, never raised: the payload of the
    next image travels in the answer to a submit that has already been saved.
    """
    w, h = image_dims(image_path(dataset_dir, img.shard, img.stem))
    unreadable = None
    try:
        data = label_path(dataset_dir, img.shard, img.stem).read_bytes()
    except FileNotFoundError:
        data = b""
    except OSError as e:
        data, unreadable = b"", f"the label file cannot be opened: {e.strerror}"
    rows = parse_rows(data.decode("utf-8", "surrogateescape"))
    return {
        "stem": img.stem, "width": w, "height": h,
        "instances": [
            {"cx": i.cx, "cy": i.cy, "w": i.w, "h": i.h, "src": src,
             "kpts": [[k.x, k.y, k.v] for k in i.kpts]}
            for src, i in enumerate(row.inst for row in rows) if i is not None
        ],
        "label_error": unreadable or describe(rows, readable=False),
        "label_warning": describe(rows, readable=True),
        "flag": ({"score": img.flag_score, "reason": img.flag_reason or ""}
                 if img.in_bad_labels else None),
    }
