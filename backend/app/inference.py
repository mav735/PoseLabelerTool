import threading
from pathlib import Path

NUM_KPTS = 15

_models = {}                # path -> (file version, model)
_lock = threading.Lock()
_predict_lock = threading.Lock()


class ModelError(Exception):
    """The model cannot be used. The text is a sentence for the user."""


def iou(a, b) -> float:
    x1 = max(a[0], b[0]); y1 = max(a[1], b[1])
    x2 = min(a[2], b[2]); y2 = min(a[3], b[3])
    inter = max(0.0, x2 - x1) * max(0.0, y2 - y1)
    if inter <= 0:
        return 0.0
    area_a = (a[2] - a[0]) * (a[3] - a[1])
    area_b = (b[2] - b[0]) * (b[3] - b[1])
    return inter / (area_a + area_b - inter)


def suppress_overlaps(preds, iou_thr):
    """Of several predictions of one person keep the surest. People who merely
    stand close together overlap less than that and all stay."""
    order = sorted(preds, key=lambda p: p[1], reverse=True)
    kept = []
    for p in order:
        if all(iou(p[0], k[0]) <= iou_thr for k in kept):
            kept.append(p)
    return kept


def pred_to_instances(preds):
    out = []
    for box, conf, kpts in preds:
        inst = []
        for k in range(min(15, len(kpts))):
            kx, ky, kc = float(kpts[k][0]), float(kpts[k][1]), float(kpts[k][2])
            v = 2 if kc > 0.5 else (1 if kc > 0.15 else 0)
            inst.append([kx, ky, v])
        while len(inst) < 15:
            inst.append([0.0, 0.0, 0])
        out.append({"kpts": inst, "box": [float(v) for v in box], "conf": float(conf)})
    return out


def device():
    import torch
    return 0 if torch.cuda.is_available() else "cpu"


def file_version(path) -> str:
    """Changes when the file is replaced, so nothing outlives a retrained model."""
    st = Path(path).stat()
    return f"{st.st_mtime_ns}-{st.st_size}"


def load_model(path: str):
    name = Path(path).name
    with _lock:
        try:
            version = file_version(path)
        except OSError:
            raise ModelError(f"the model {name} is not on the server any more")
        if path in _models and _models[path][0] == version:
            return _models[path][1]
        _models.pop(path, None)
        try:
            from ultralytics import YOLO
        except ImportError as e:
            raise ModelError("this server has no torch and ultralytics, "
                             "so it cannot run a model") from e
        try:
            model = YOLO(path)
        except Exception as e:
            raise ModelError(f"{name} cannot be loaded as a YOLO model") from e
        # Any other model would "see nobody" on every image, or give points in
        # another order, and nobody would notice.
        points = list(getattr(model.model, "kpt_shape", None) or [0])[0]
        if model.task != "pose" or points != NUM_KPTS:
            raise ModelError(f"{name} is not a pose model with {NUM_KPTS} keypoints")
        _models[path] = (version, model)
        return model


def read_image(path):
    """The image as BGR pixels, turned the way it is shown; None if it cannot be read."""
    import cv2
    import numpy as np
    try:
        data = np.fromfile(str(path), dtype=np.uint8)
    except OSError:
        return None
    return cv2.imdecode(data, cv2.IMREAD_COLOR) if data.size else None


def _predict(model, source, conf, iou_thr) -> list:
    with _predict_lock:
        results = model.predict(source, imgsz=640, conf=conf, iou=iou_thr, verbose=False, device=device())
    return [suppress_overlaps(_people(r), iou_thr) for r in results]


def _people(result) -> list:
    if result.boxes is None or result.keypoints is None:
        return []
    return list(zip(result.boxes.xyxy.cpu().numpy(),
                    (float(c) for c in result.boxes.conf.cpu().numpy()),
                    result.keypoints.data.cpu().numpy()))


def run_pred(model, source, conf=0.15, iou_thr=0.45):
    return _predict(model, source, conf, iou_thr)[0]


def run_pred_batch(model, images, conf=0.15, iou_thr=0.45) -> list:
    """What run_pred finds, for each of several images from read_image."""
    # Images of different sizes in one batch would all be padded to a square,
    # which gives other predictions than the same image on its own.
    by_size = {}
    for i, image in enumerate(images):
        by_size.setdefault(image.shape, []).append(i)
    out = [None] * len(images)
    for indexes in by_size.values():
        found = _predict(model, [images[i] for i in indexes], conf, iou_thr)
        for i, preds in zip(indexes, found):
            out[i] = preds
    return out
