import { describe, it, expect } from "vitest";
import {
  NUM_KPTS, KPT_NAMES, KPT_FULL_NAMES, KPT_SIDE, SKELETON, FLIP_IDX, GT_COLOR, PRED_COLOR, SIDE_COLORS,
} from "./constants";

describe("constants", () => {
  it("has 15 named keypoints in order", () => {
    expect(NUM_KPTS).toBe(15);
    expect(KPT_NAMES).toEqual(["hd","ch","pl","ls","rs","lh","rh","lw","rw","lf","rf","le","re","lk","rk"]);
  });
  it("has the 14 skeleton edges", () => {
    expect(SKELETON).toHaveLength(14);
    expect(SKELETON).toContainEqual([3, 11]);
    expect(SKELETON).toContainEqual([14, 10]);
  });
  it("has flip_idx", () => {
    expect(FLIP_IDX).toEqual([0,1,2,4,3,6,5,8,7,10,9,12,11,14,13]);
  });
  it("names the side each keypoint is on, consistently with the flip", () => {
    KPT_FULL_NAMES.forEach((name, k) => {
      const side = name.startsWith("Left") ? "left" : name.startsWith("Right") ? "right" : "mid";
      expect(KPT_SIDE[k]).toBe(side);
      expect(KPT_FULL_NAMES[FLIP_IDX[k]]).toBe(name.replace(/Left|Right/, (s) => s === "Left" ? "Right" : "Left"));
    });
  });
  it("gives every side and source its own colour", () => {
    expect(new Set([GT_COLOR, PRED_COLOR, ...Object.values(SIDE_COLORS)]).size).toBe(5);
  });
});
