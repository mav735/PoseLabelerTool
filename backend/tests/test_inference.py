import json
import sys
from types import SimpleNamespace

import numpy as np
import pytest
from PIL import Image as PILImage

from app import inference
from app.inference import (ModelError, iou, load_model, pred_to_instances, read_image, run_pred,
                           run_pred_batch, suppress_overlaps)


def test_iou():
    assert iou((0, 0, 10, 10), (0, 0, 10, 10)) == 1.0
    assert iou((0, 0, 10, 10), (20, 20, 30, 30)) == 0.0
    assert abs(iou((0, 0, 10, 10), (5, 0, 15, 10)) - (50 / 150)) < 1e-6


def test_suppress_overlaps_keeps_highest_conf():
    a = ((0, 0, 10, 10), 0.9, [])
    b = ((1, 1, 11, 11), 0.5, [])   # overlaps a
    c = ((100, 100, 110, 110), 0.7, [])  # disjoint
    kept = suppress_overlaps([b, a, c], 0.45)
    confs = sorted(p[1] for p in kept)
    assert confs == [0.7, 0.9]      # b suppressed by a; c kept


def test_two_people_who_overlap_both_survive():
    one, other = ((0, 0, 10, 10), 0.9, []), ((5, 0, 15, 10), 0.5, [])       # IoU 1/3
    assert suppress_overlaps([one, other], 0.45) == [one, other]


def test_pred_to_instances_maps_visibility():
    kpts = [[10.0, 20.0, 0.9], [30.0, 40.0, 0.3], [50.0, 60.0, 0.05]] + [[0.0, 0.0, 0.0]] * 12
    out = pred_to_instances([((0, 0, 5, 5), 0.8, kpts)])
    assert len(out) == 1
    ks = out[0]["kpts"]
    assert len(ks) == 15
    assert ks[0] == [10.0, 20.0, 2]
    assert ks[1] == [30.0, 40.0, 1]
    assert ks[2] == [50.0, 60.0, 0]


def test_pred_to_instances_gives_plain_numbers():
    box, conf = np.array([1, 2, 3, 4.5], np.float32), np.float32(0.75)
    [out] = pred_to_instances([(box, conf, np.zeros((15, 3), np.float32))])
    assert json.dumps(out["box"]) == "[1.0, 2.0, 3.0, 4.5]" and json.dumps(out["conf"]) == "0.75"


class _Tensor(np.ndarray):
    def cpu(self):
        return self

    def numpy(self):
        return np.asarray(self)


def _tensor(values):
    return np.array(values, dtype=float).view(_Tensor)


class FakeYOLO:
    """Stands in for ultralytics.YOLO: "sees" one person whose confidence is the
    mean of the image / 255, and remembers what it was asked."""
    loaded = 0
    task = "pose"
    model = SimpleNamespace(kpt_shape=[15, 3])
    boxes = [[0, 0, 9, 9]]

    def __init__(self, path):
        if b"broken" in open(path, "rb").read():
            raise EOFError("Ran out of input")
        type(self).loaded += 1
        self.batches = []

    def predict(self, source, **kwargs):
        self.batches.append([im.shape for im in source])
        n = len(self.boxes)
        return [SimpleNamespace(
            boxes=SimpleNamespace(xyxy=_tensor(self.boxes), conf=_tensor([im.mean() / 255] * n)),
            keypoints=SimpleNamespace(data=_tensor([[[1, 2, 0.9]] * 15] * n))) for im in source]


@pytest.fixture
def yolo(monkeypatch):
    class Yolo(FakeYOLO):
        pass
    monkeypatch.setitem(sys.modules, "ultralytics", SimpleNamespace(YOLO=Yolo))
    monkeypatch.setitem(sys.modules, "torch",
                        SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False)))
    monkeypatch.setattr(inference, "_models", {})
    return Yolo


def test_a_model_is_loaded_once_until_its_file_changes(yolo, tmp_path):
    path = tmp_path / "m.pt"
    path.write_bytes(b"one")
    first = load_model(str(path))
    assert load_model(str(path)) is first
    path.write_bytes(b"retrained")
    assert load_model(str(path)) is not first
    assert yolo.loaded == 2
    assert len(inference._models) == 1      # the old weights are not kept


@pytest.mark.parametrize("task, points", [("detect", None), ("pose", [17, 3])])
def test_a_model_for_something_else_is_refused(yolo, tmp_path, task, points):
    path = tmp_path / "m.pt"
    path.write_bytes(b"one")
    yolo.task, yolo.model = task, SimpleNamespace(kpt_shape=points)
    with pytest.raises(ModelError, match="m.pt is not a pose model with 15 keypoints"):
        load_model(str(path))


def test_a_model_that_cannot_be_loaded_says_so(yolo, tmp_path, monkeypatch):
    path = tmp_path / "m.pt"
    path.write_bytes(b"broken")
    with pytest.raises(ModelError, match="m.pt cannot be loaded"):
        load_model(str(path))
    with pytest.raises(ModelError, match="not on the server"):
        load_model(str(tmp_path / "gone.pt"))
    monkeypatch.setitem(sys.modules, "ultralytics", None)       # what a missing package does
    with pytest.raises(ModelError, match="no torch"):
        load_model(str(path))


def test_a_batch_keeps_the_order_and_never_mixes_sizes(yolo, tmp_path):
    path = tmp_path / "m.pt"
    path.write_bytes(b"one")
    model = load_model(str(path))
    small, wide = (8, 8, 3), (8, 16, 3)
    images = [np.full(shape, value, np.uint8)
              for shape, value in ((small, 51), (wide, 102), (small, 153), (wide, 204))]
    found = run_pred_batch(model, images)
    assert [round(preds[0][1], 3) for preds in found] == [0.2, 0.4, 0.6, 0.8]
    assert model.batches == [[small, small], [wide, wide]]


def test_overlapping_people_reach_the_oracle_and_the_editor(yolo, tmp_path):
    path = tmp_path / "m.pt"
    path.write_bytes(b"one")
    yolo.boxes = [[0, 0, 10, 10], [5, 0, 15, 10], [1, 0, 11, 10]]    # the last is the first again
    model, image = load_model(str(path)), np.zeros((8, 8, 3), np.uint8)
    for found in (run_pred(model, [image]), *run_pred_batch(model, [image])):
        assert [list(box) for box, _conf, _kpts in found] == yolo.boxes[:2]


def test_read_image(tmp_path):
    exif = PILImage.Exif()
    exif[0x0112] = 6                        # shown turned by 90 degrees
    PILImage.new("RGB", (20, 10)).save(tmp_path / "1.jpg", exif=exif)
    assert read_image(tmp_path / "1.jpg").shape == (20, 10, 3)
    (tmp_path / "2.jpg").write_bytes(b"")
    (tmp_path / "3.jpg").write_bytes(b"not a picture")
    assert [read_image(tmp_path / f"{n}.jpg") for n in (2, 3, 4)] == [None] * 3
