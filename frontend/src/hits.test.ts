import { describe, it, expect } from "vitest";
import { handleAt, hitInstance, iou, nearestKpt, pick, pointInBox } from "./hits";
import type { Box, EInstance } from "./editor";

const blank = () => Array.from({ length: 15 }, () => ({ x: 0, y: 0, v: 0 }));
function person(id: number, box: Box, points: [number, number, number][] = []): EInstance {
  const kpts = blank();
  points.forEach(([x, y, v], k) => { kpts[k] = { x, y, v }; });
  return { id, kpts, box };
}

describe("hits", () => {
  it("pointInBox", () => {
    expect(pointInBox([10, 10, 50, 50], 30, 30)).toBe(true);
    expect(pointInBox([10, 10, 50, 50], 5, 30)).toBe(false);
  });

  it("hitInstance returns the smallest containing box", () => {
    const people = [person(7, [0, 0, 100, 100]), person(9, [40, 40, 60, 60])];
    expect(hitInstance(people, 50, 50)).toBe(9);
    expect(hitInstance(people, 10, 10)).toBe(7);
    expect(hitInstance(people, 200, 200)).toBeNull();
  });

  it("nearestKpt finds a point within the radius, measured on the screen", () => {
    const people = [person(4, [0, 0, 400, 400], [[320, 320, 2]])];
    expect(nearestKpt(people, 322, 322, 1)).toMatchObject({ id: 4, k: 0 });
    expect(nearestKpt(people, 330, 320, 1)).not.toBeNull();
    expect(nearestKpt(people, 330, 320, 2)).toBeNull(); // 20 screen px
  });

  it("nearestKpt never finds a point that has no place, but does find an absent one that has", () => {
    const people = [person(1, [0, 0, 400, 400], [[200, 200, 0]])];
    expect(nearestKpt(people, 1, 1, 1)).toBeNull();
    expect(nearestKpt(people, 201, 200, 1)).toMatchObject({ id: 1, k: 0 });
  });

  it("handleAt tells sides from corners and ignores the inside", () => {
    const box: Box = [100, 100, 200, 300];
    expect(handleAt(box, 101, 200, 6)).toMatchObject({ x: 0, y: null });
    expect(handleAt(box, 150, 298, 6)).toMatchObject({ x: null, y: 3 });
    expect(handleAt(box, 203, 97, 6)).toMatchObject({ x: 2, y: 1 });
    expect(handleAt(box, 150, 200, 6)).toBeNull();
    expect(handleAt(box, 101, 320, 6)).toBeNull();
  });

  it("pick offers box sides of the selected person only", () => {
    const people = [person(1, [100, 100, 200, 300])];
    expect(pick(people, 1, 101, 200, 1)).toEqual({ kind: "side", id: 1, handle: { x: 0, y: null } });
    expect(pick(people, null, 101, 200, 1)).toBeNull();
  });

  it("pick takes the point on its dot and the nearer of the two elsewhere", () => {
    const people = [person(1, [100, 100, 200, 300], [[104, 200, 2]])];
    expect(pick(people, 1, 102, 200, 1)).toMatchObject({ kind: "point", k: 0 }); // on the dot
    expect(pick(people, 1, 97, 203, 1)).toMatchObject({ kind: "side" });
    expect(pick(people, 1, 111, 200, 1)).toMatchObject({ kind: "point", k: 0 });
  });

  it("iou", () => {
    expect(iou([0, 0, 10, 10], [0, 0, 10, 10])).toBe(1);
    expect(iou([0, 0, 10, 10], [5, 0, 15, 10])).toBeCloseTo(1 / 3);
    expect(iou([0, 0, 10, 10], [20, 20, 30, 30])).toBe(0);
    expect(iou(null, [0, 0, 1, 1])).toBe(0);
  });
});
