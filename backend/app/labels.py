import math
from dataclasses import dataclass

NUM_KPTS = 15
BBOX_MARGIN = 0.02
MIN_BOX_SIDE = 8.0          # pixels
COLUMNS = 5 + NUM_KPTS * 3
KPT_NAMES = ["hd", "ch", "pl", "ls", "rs", "lh", "rh",
             "lw", "rw", "lf", "rf", "le", "re", "lk", "rk"]
SKELETON = [(0, 1), (1, 2), (1, 3), (1, 4),
            (3, 11), (11, 7), (4, 12), (12, 8),
            (2, 5), (2, 6), (5, 13), (13, 9), (6, 14), (14, 10)]
FLIP_IDX = [0, 1, 2, 4, 3, 6, 5, 8, 7, 10, 9, 12, 11, 14, 13]


@dataclass
class Keypoint:
    x: float
    y: float
    v: int


@dataclass
class Instance:
    cx: float
    cy: float
    w: float
    h: float
    kpts: list


@dataclass
class Row:
    """One non-blank line of a label file."""
    raw: str                        # as in the file, line ending included
    cls: str = "0"
    inst: Instance | None = None    # None: the row cannot be read
    problem: str | None = None      # why it cannot be read, or why the trainer rejects it
    intact: bool = False            # can be written back as it is


def _visibility(v: float) -> int:
    if v <= 0:
        return 0
    if v < 1:                       # a confidence, not a flag
        return 2 if v > 0.5 else 1
    return 2 if v >= 1.5 else 1


def _trainer_objection(vals: list) -> str | None:
    """Why the trainer drops an image with this row (its verify_image_label)."""
    if len(vals) == 5:
        return "has a box but no keypoints"
    if min(vals[1:]) < -0.01 or max(vals[1:5] + vals[5::3] + vals[6::3]) > 1.01:
        return "goes outside the image"
    if min(vals[3:5]) < 0:
        return "has a negative box size"
    if vals[0] < 0 or vals[0] % 1:
        return "has an invalid class id"
    return None


def _parse_row(line: str) -> Row:
    p = line.split()
    if len(p) not in (5, COLUMNS):
        return Row(line, problem=f"has {len(p)} columns instead of {COLUMNS}")
    try:
        vals = [float(v) for v in p]
    except ValueError:
        return Row(line, problem="has something that is not a number")
    if not all(map(math.isfinite, vals)):
        return Row(line, problem="has a value that is not finite")
    kpts = [Keypoint(vals[i], vals[i + 1], _visibility(vals[i + 2]))
            for i in range(5, len(vals), 3)] or [Keypoint(0.0, 0.0, 0) for _ in range(NUM_KPTS)]
    coords = vals[1:5] + vals[5::3] + vals[6::3]
    return Row(line, p[0], Instance(*vals[1:5], kpts), _trainer_objection(vals),
               intact=len(p) == COLUMNS and min(vals[1:]) >= 0 and max(coords) <= 1)


def parse_rows(text: str) -> list[Row]:
    return [_parse_row(line) for line in text.splitlines(keepends=True) if line.strip()]


def parse_label(text: str) -> list:
    return [row.inst for row in parse_rows(text) if row.inst is not None]


def in_pixels(text: str, w: int, h: int) -> list[dict]:
    """The people of a label file, with `bbox` as (cx, cy, w, h)."""
    return [{"bbox": (i.cx * w, i.cy * h, i.w * w, i.h * h),
             "kpts": [(k.x * w, k.y * h, k.v) for k in i.kpts]} for i in parse_label(text)]


def describe(rows: list, readable: bool) -> str | None:
    """What is wrong with the rows that can be read, or with those that cannot."""
    bad = [f"row {n} {row.problem}" for n, row in enumerate(rows, 1)
           if row.problem and (row.inst is not None) == readable]
    if len(bad) > 3:
        bad[3:] = [f"{len(bad) - 3} more"]
    return ", ".join(bad) or None


def _span(lo: float, hi: float, bound: float, side: float) -> tuple:
    """Clamp lo..hi to 0..bound, at least `side` long if that fits."""
    lo, hi = min(max(lo, 0.0), bound), min(max(hi, 0.0), bound)
    side = min(side, bound)
    if hi - lo < side:
        lo = min(max((lo + hi - side) / 2, 0.0), bound - side)
        hi = lo + side
    return lo, hi


def fit_box(xs, ys, w_bound, h_bound, margin=BBOX_MARGIN):
    if not xs:
        return None
    minx, maxx, miny, maxy = min(xs), max(xs), min(ys), max(ys)
    mw, mh = (maxx - minx) * margin, (maxy - miny) * margin
    x1, x2 = _span(minx - mw, maxx + mw, float(w_bound), MIN_BOX_SIDE)
    y1, y2 = _span(miny - mh, maxy + mh, float(h_bound), MIN_BOX_SIDE)
    return x1, y1, x2, y2


def clamp_box(box, w_bound, h_bound):
    """The box inside the image. A side of less than a pixel gets the minimum size."""
    spans = []
    for a, b, bound in ((box[0], box[2], float(w_bound)), (box[1], box[3], float(h_bound))):
        lo, hi = _span(min(a, b), max(a, b), bound, 0.0)
        spans.append((lo, hi) if hi - lo >= 1 else _span(lo, hi, bound, MIN_BOX_SIDE))
    (x1, x2), (y1, y2) = spans
    return x1, y1, x2, y2


def format_instance(box, kpts, w, h, cls: str = "0") -> str:
    x1, y1, x2, y2 = box
    cx = ((x1 + x2) / 2) / w
    cy = ((y1 + y2) / 2) / h
    bw = (x2 - x1) / w
    bh = (y2 - y1) / h
    parts = [f"{cls} {cx:.6f} {cy:.6f} {bw:.6f} {bh:.6f}"]
    for kp in kpts:
        parts.append(f"{kp.x / w:.6f} {kp.y / h:.6f} {kp.v}")
    return " ".join(parts)


def write_label_text(lines) -> str:
    return "\n".join(lines) + ("\n" if lines else "")
