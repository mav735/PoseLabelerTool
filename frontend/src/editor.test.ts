import { describe, it, expect } from "vitest";
import {
  cycleVis, dragSides, fitBox, movePerson, movePoint, refit, setVis, swapSides, type Box, type EInstance,
} from "./editor";

const kp = (x: number, y: number, v: number) => ({ x, y, v });
const none = (n: number) => Array.from({ length: n }, () => kp(0, 0, 0));
const W = 640, H = 480;

/** Points at (100,50) and (200,150), box as given (default: the fit). */
function person(box?: Box, v = 2): EInstance {
  const kpts = [kp(100, 50, v), kp(200, 150, v), ...none(13)];
  return { id: 1, kpts, box: box ?? fitBox(kpts, W, H), src: 0 };
}

describe("fitBox", () => {
  it("mirrors the backend (margin 2% of span, clamped)", () => {
    expect(fitBox(person().kpts, W, H)).toEqual([98, 48, 202, 152]);
  });
  it("returns null with no labelled keypoints", () => {
    expect(fitBox([kp(10, 10, 0), kp(20, 20, 0)], W, H)).toBeNull();
  });
  it("stays inside the image", () => {
    expect(fitBox([kp(0, 0, 2), kp(640, 480, 2)], W, H)).toEqual([0, 0, 640, 480]);
  });
  it("is at least 8 px a side, also in a corner", () => {
    expect(fitBox([kp(100, 100, 2)], W, H)).toEqual([96, 96, 104, 104]);
    expect(fitBox([kp(640, 0, 2)], W, H)).toEqual([632, 0, 640, 8]);
  });
});

describe("the box when a point moves", () => {
  it("follows with the sides that rested on the points", () => {
    expect(movePoint(person(), 1, 180, 120, W, H).box).toEqual([98.4, 48.6, 181.6, 121.4]);
  });
  it("keeps the sides that were placed on purpose", () => {
    const box = movePoint(person([98, 20, 260, 152]), 1, 180, 120, W, H).box!;
    expect(box[1]).toBe(20);
    expect(box[2]).toBe(260);
    expect(box[3]).toBeCloseTo(121.4);
  });
  it("grows to hold the point", () => {
    expect(movePoint(person([90, 40, 260, 200]), 1, 300, 220, W, H).box).toEqual([90, 40, 300, 220]);
  });
  it("clamps the point and the box to the image", () => {
    const out = movePoint(person(), 1, 9999, -50, W, H);
    expect(out.kpts[1]).toEqual(kp(640, 0, 2));
    expect(out.box![2]).toBe(640);
    expect(out.box![1]).toBe(0);
  });
  it("labels an absent point as visible", () => {
    const p = person();
    p.kpts[2] = kp(150, 100, 0);
    expect(movePoint(p, 2, 160, 100, W, H).kpts[2]).toEqual(kp(160, 100, 2));
  });
  it("keeps occluded points occluded", () => {
    expect(movePoint(person(undefined, 1), 0, 110, 60, W, H).kpts[0].v).toBe(1);
  });
});

describe("visibility", () => {
  it("cycles visible, occluded, absent", () => {
    let p = person();
    const seen = [1, 2, 3].map(() => (p = cycleVis(p, 0, W, H)).kpts[0].v);
    expect(seen).toEqual([1, 0, 2]);
  });
  it("leaves the box alone when a point becomes absent, and keeps its place", () => {
    const out = setVis(person(), 1, 0, W, H);
    expect(out.box).toEqual(person().box);
    expect(out.kpts[1]).toEqual(kp(200, 150, 0));
  });
  it("grows the box when a point outside it becomes labelled", () => {
    const p = person();
    p.kpts[2] = kp(300, 100, 0);
    expect(setVis(p, 2, 1, W, H).box).toEqual([98, 48, 300, 152]);
  });
  it("gives a point without a place one next to its neighbours, not in the corner", () => {
    // chest (1) is the only labelled neighbour of the left shoulder (3)
    const out = setVis(person(), 3, 2, W, H);
    expect(out.kpts[3].x).toBe(200);
    expect(out.kpts[3].y).toBeGreaterThan(150);
    expect(out.kpts[3].y).toBeLessThan(170);
  });
  it("uses the middle of the box for a person without points", () => {
    const out = setVis({ id: 1, kpts: none(15), box: [100, 100, 200, 200] }, 0, 2, W, H);
    expect(out.kpts[0]).toEqual(kp(150, 150, 2));
    expect(out.box).toEqual([100, 100, 200, 200]);
  });
  it("does nothing when the value is already set", () => {
    const p = person();
    expect(setVis(p, 0, 2, W, H)).toBe(p);
  });
});

describe("moving a person", () => {
  it("takes the box along", () => {
    const out = movePerson(person([90, 40, 260, 200]), 10, 20, W, H);
    expect(out.kpts[0]).toEqual(kp(110, 70, 2));
    expect(out.box).toEqual([100, 60, 270, 220]);
  });
  it("stops when the box reaches the edge, without squeezing the pose", () => {
    const out = movePerson(person([90, 40, 260, 200]), -500, 0, W, H);
    expect(out.box).toEqual([0, 40, 170, 200]);
    expect(out.kpts[1].x - out.kpts[0].x).toBe(100);
  });
  it("leaves points without a place where they are", () => {
    expect(movePerson(person(), 10, 10, W, H).kpts[5]).toEqual(kp(0, 0, 0));
  });
  it("clamps absent points that would leave the image", () => {
    const p = person();
    p.kpts[2] = kp(5, 100, 0);
    expect(movePerson(p, -50, 0, W, H).kpts[2]).toEqual(kp(0, 100, 0));
  });
});

describe("box sides", () => {
  it("move one by one and in corners", () => {
    expect(dragSides(person(), { x: 2, y: null }, 50, 99, W, H).box).toEqual([98, 48, 252, 152]);
    expect(dragSides(person(), { x: 0, y: 1 }, -10, -20, W, H).box).toEqual([88, 28, 202, 152]);
  });
  it("stop at the outermost point and at the image edge", () => {
    expect(dragSides(person(), { x: 2, y: null }, -90, 0, W, H).box![2]).toBe(200);
    expect(dragSides(person(), { x: 2, y: null }, 9999, 0, W, H).box![2]).toBe(640);
  });
  it("cannot cross on a person without points", () => {
    const p: EInstance = { id: 1, kpts: none(15), box: [100, 100, 200, 200] };
    expect(dragSides(p, { x: 0, y: null }, 500, 0, W, H).box).toEqual([192, 100, 200, 200]);
  });
  it("go back to the points with refit", () => {
    expect(refit(person([10, 10, 400, 400]), W, H).box).toEqual([98, 48, 202, 152]);
    const empty: EInstance = { id: 1, kpts: none(15), box: [1, 2, 30, 40] };
    expect(refit(empty, W, H).box).toEqual([1, 2, 30, 40]);
  });
});

it("swapSides exchanges left and right and nothing else", () => {
  const p: EInstance = { id: 1, kpts: Array.from({ length: 15 }, (_, i) => kp(i, i, 2)), box: [0, 0, 20, 20] };
  const out = swapSides(p);
  expect(out.kpts.map((k) => k.x)).toEqual([0, 1, 2, 4, 3, 6, 5, 8, 7, 10, 9, 12, 11, 14, 13]);
  expect(out.box).toEqual(p.box);
  expect(swapSides(out)).toEqual(p);
});
