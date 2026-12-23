from app.labels import (
    NUM_KPTS, KPT_NAMES, SKELETON, FLIP_IDX,
    Keypoint, Instance, parse_label, fit_box, format_instance, write_label_text,
    clamp_box, describe, parse_rows,
)


def test_constants():
    assert NUM_KPTS == 15
    assert KPT_NAMES[0] == "hd" and KPT_NAMES[7] == "lw" and KPT_NAMES[14] == "rk"
    assert (3, 11) in SKELETON and (14, 10) in SKELETON and len(SKELETON) == 14
    assert FLIP_IDX == [0, 1, 2, 4, 3, 6, 5, 8, 7, 10, 9, 12, 11, 14, 13]


def test_parse_empty_is_background():
    assert parse_label("") == []
    assert parse_label("\n\n") == []


def test_parse_full_line():
    line = "0 0.5 0.5 0.1 0.2 " + " ".join("0.40 0.30 2" for _ in range(15))
    insts = parse_label(line)
    assert len(insts) == 1
    i = insts[0]
    assert (i.cx, i.cy, i.w, i.h) == (0.5, 0.5, 0.1, 0.2)
    assert len(i.kpts) == 15
    assert i.kpts[0] == Keypoint(0.40, 0.30, 2)


def test_parse_short_line_skipped():
    assert parse_label("0 0.5 0.5") == []


def test_fit_box_none_when_no_points():
    assert fit_box([], [], 640, 640) is None


def test_fit_box_matches_reference_math():
    xs = [100.0, 200.0]
    ys = [50.0, 150.0]
    box = fit_box(xs, ys, 640, 640, margin=0.02)
    assert box == (98.0, 48.0, 202.0, 152.0)


def test_fit_box_clamps_to_bounds():
    box = fit_box([0.0, 640.0], [0.0, 640.0], 640, 640, margin=0.02)
    assert box == (0.0, 0.0, 640.0, 640.0)


def test_format_instance_matches_writer():
    kpts = [Keypoint(320.0, 320.0, 2)] + [Keypoint(0.0, 0.0, 0) for _ in range(14)]
    line = format_instance((300.0, 300.0, 340.0, 340.0), kpts, 640, 640)
    parts = line.split()
    assert parts[0] == "0"
    assert parts[1] == "0.500000" and parts[2] == "0.500000"
    assert parts[3] == "0.062500" and parts[4] == "0.062500"
    assert parts[5] == "0.500000" and parts[6] == "0.500000" and parts[7] == "2"
    assert parts[8] == "0.000000" and parts[10] == "0"


def test_write_label_text():
    assert write_label_text([]) == ""
    assert write_label_text(["a", "b"]) == "a\nb\n"


def _row(cls="0", box="0.5 0.5 0.1 0.2", v="2", n=15):
    return f"{cls} {box} " + " ".join(f"0.4 0.3 {v}" for _ in range(n))


def test_parse_reports_the_rows_it_cannot_read():
    text = "\n".join([_row(), "", _row(n=10), "0 0.5 abc", _row(box="0.5 nan 0.1 0.2"),
                      _row(box="0.5 x 0.1 0.2")])
    rows = parse_rows(text)
    assert [r.inst is not None for r in rows] == [True, False, False, False, False]
    assert describe(rows[:3], readable=False) == (
        "row 2 has 35 columns instead of 50, row 3 has 3 columns instead of 50")
    assert "not finite" in rows[3].problem and "not a number" in rows[4].problem
    assert describe(rows, readable=False).endswith(", 1 more")
    assert describe(rows, readable=True) is None


def test_parse_box_only_row_has_fifteen_unlabelled_points():
    row, = parse_rows("0 0.5 0.5 0.1 0.2")
    assert [k.v for k in row.inst.kpts] == [0] * 15
    assert row.problem == "has a box but no keypoints"      # and the trainer wants 50 columns


def test_visibility_of_confidences():
    got = {v: parse_label(_row(v=v))[0].kpts[0].v
           for v in ("0", "0.2", "0.5", "0.51", "0.9", "1", "1.4", "1.5", "2", "3")}
    assert got == {"0": 0, "0.2": 1, "0.5": 1, "0.51": 2, "0.9": 2, "1": 1, "1.4": 1,
                   "1.5": 2, "2": 2, "3": 2}


def test_trainer_objections():
    def objection(line):
        return parse_rows(line)[0].problem
    assert objection(_row()) is None
    assert objection(_row(box="-0.005 0.5 0.1 0.2")) is None       # tolerated
    assert "outside" in objection(_row(box="-0.02 0.5 0.1 0.2"))
    assert "outside" in objection(_row().replace("0.3 2", "1.02 2", 1))
    assert "negative box" in objection(_row(box="0.5 0.5 -0.001 0.2"))
    assert "class id" in objection(_row(cls="-1"))


def test_fit_box_has_a_minimum_size():
    assert fit_box([100.0], [50.0], 640, 640) == (96.0, 46.0, 104.0, 54.0)
    assert fit_box([640.0], [0.0], 640, 640) == (632.0, 0.0, 640.0, 8.0)      # pushed inside


def test_clamp_box():
    assert clamp_box((-20, 30, 50, 700), 640, 640) == (0.0, 30.0, 50.0, 640.0)
    assert clamp_box((50, 60, 10, 20), 640, 640) == (10.0, 20.0, 50.0, 60.0)   # corners swapped
    assert clamp_box((700, 100, 720, 103), 640, 640) == (632.0, 100.0, 640.0, 103.0)
