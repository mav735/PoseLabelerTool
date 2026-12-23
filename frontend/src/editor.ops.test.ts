import { describe, it, expect } from "vitest";
import {
  addPrediction, changePerson, isChanged, placeKpt, removePerson, skipKpt, startAdd, stepBack, stopAdd,
  takePrediction, toSubmit, ADD_ORDER, type Box, type Doc, type EInstance,
} from "./editor";
import { begin, commit, undo } from "./history";

const W = 640, H = 480;

function person(id: number, box: Box, src?: number): EInstance {
  const [x1, y1, x2, y2] = box;
  return {
    id, box, src,
    kpts: Array.from({ length: 15 }, (_, i) => ({ x: x1 + (x2 - x1) * i / 14, y: y1 + (y2 - y1) * i / 14, v: 2 })),
  };
}
const doc = (...people: EInstance[]): Doc => ({ people, used: [], add: null });
const A = person(0, [100, 100, 200, 300], 0);
const B = person(1, [300, 100, 400, 300], 1);

describe("adding a person", () => {
  it("walks the points in anatomical order and ends after the last", () => {
    let d = startAdd(doc());
    for (let i = 0; i < 15; i++) d = placeKpt(d, 10 + i, 20 + i, W, H);
    expect(d.add).toBeNull();
    expect(d.people).toHaveLength(1);
    ADD_ORDER.forEach((k, i) => expect(d.people[0].kpts[k]).toEqual({ x: 10 + i, y: 20 + i, v: 2 }));
  });

  it("keeps the box around the points while adding, at least 8 px", () => {
    let d = placeKpt(startAdd(doc()), 100, 100, W, H);
    expect(d.people[0].box).toEqual([96, 96, 104, 104]);
    d = placeKpt(d, 200, 200, W, H);
    expect(d.people[0].box).toEqual([98, 98, 202, 202]);
  });

  it("clamps a click beside the picture", () => {
    expect(placeKpt(startAdd(doc()), 700, -4, W, H).people[0].kpts[0]).toEqual({ x: 640, y: 0, v: 2 });
  });

  it("leaves a skipped point absent", () => {
    const d = placeKpt(skipKpt(startAdd(doc())), 50, 50, W, H);
    expect(d.people[0].kpts[0].v).toBe(0);
    expect(d.people[0].kpts[1].v).toBe(2);
  });

  it("starting twice does not start a second person", () => {
    const d = startAdd(doc(A));
    expect(startAdd(d)).toBe(d);
  });

  it("writes to its own person whatever joins the list meanwhile", () => {
    let d = placeKpt(startAdd(doc(A)), 500, 50, W, H);
    const own = d.add!.id;
    d = addPrediction(d, person(0, [10, 10, 60, 90])).doc;
    d = placeKpt(d, 510, 80, W, H);
    expect(d.people.find((i) => i.id === own)!.kpts[1]).toEqual({ x: 510, y: 80, v: 2 });
    expect(d.people[2].kpts).toEqual(person(0, [10, 10, 60, 90]).kpts);
    expect(d.people[0]).toBe(A);
  });

  it("never shares an id with a prediction added before the first point", () => {
    const d = placeKpt(addPrediction(startAdd(doc(A)), B).doc, 5, 5, W, H);
    expect(new Set(d.people.map((i) => i.id)).size).toBe(3);
  });

  it("ends when that person is deleted, and goes on when another one is", () => {
    const d = placeKpt(startAdd(doc(A)), 500, 50, W, H);
    expect(removePerson(d, d.add!.id)).toEqual(doc(A));
    expect(removePerson(d, A.id).add).not.toBeNull();
    expect(removePerson(startAdd(doc(A)), 1)).toEqual(doc(A)); // no point placed yet
  });

  it("steps back one point at a time", () => {
    let d = placeKpt(placeKpt(startAdd(doc()), 100, 100, W, H), 200, 200, W, H);
    d = stepBack(d, W, H);
    expect(d.add!.idx).toBe(1);
    expect(d.people[0].kpts[1]).toEqual({ x: 0, y: 0, v: 0 });
    expect(d.people[0].box).toEqual([96, 96, 104, 104]);
    d = stepBack(d, W, H);
    expect(d.people).toHaveLength(0);
    expect(stepBack(d, W, H)).toBe(d);
  });

  it("leaves no trace when stopped before the first point", () => {
    const h = begin(doc(A));
    const stopped = stopAdd(commit(h, startAdd(h.now)));
    expect(stopped.now).toBe(h.now);
    expect(stopped.past).toHaveLength(0);
  });

  it("undo after the end of adding returns to the last point", () => {
    let h = begin(doc());
    h = commit(h, startAdd(h.now));
    h = commit(h, placeKpt(h.now, 9, 9, W, H));
    h = stopAdd(h);
    expect(h.now.add).toBeNull();
    expect(h.now.people).toHaveLength(1);
    expect(undo(h).now.add).toEqual({ id: 0, idx: 0 });
  });
});

describe("changing the document", () => {
  it("changePerson leaves the others, and an unchanged document, untouched", () => {
    const d = doc(A, B);
    const out = changePerson(d, 1, (i) => ({ ...i, box: [0, 0, 9, 9] }));
    expect(out.people[0]).toBe(A);
    expect(out.people[1].box).toEqual([0, 0, 9, 9]);
    expect(changePerson(d, 1, (i) => i)).toBe(d);
    expect(changePerson(d, 99, () => A)).toBe(d);
  });
  it("isChanged compares people, not lists", () => {
    expect(isChanged([A, B], [A, B])).toBe(false);
    expect(isChanged([A], [A, B])).toBe(true);
    expect(isChanged([A, { ...B }], [A, B])).toBe(true);
  });
});

describe("using a prediction", () => {
  const nearA = person(0, [105, 105, 205, 305]), nearB = person(1, [290, 100, 395, 300]);
  const alone = person(2, [500, 100, 560, 200]);

  it("replaces the selected person with the best overlap and keeps their row", () => {
    const r = takePrediction(doc(A, B), [nearB, nearA, alone], 0);
    if ("why" in r) throw new Error(r.why);
    expect(r.id).toBe(0);
    expect(r.doc.people[0]).toEqual({ id: 0, src: 0, kpts: nearA.kpts, box: nearA.box });
    expect(r.doc.used).toEqual([0]);
  });
  it("does not put a neighbour's prediction on the selected person", () => {
    const C = person(2, [190, 100, 300, 300]); // touches both
    expect(takePrediction(doc(A, B, C), [nearB], 2)).toHaveProperty("why");
  });
  it("adds the only prediction that matches nobody", () => {
    const r = takePrediction(doc(A, B), [nearA, nearB, alone], null);
    if ("why" in r) throw new Error(r.why);
    expect(r.doc.people[2]).toMatchObject({ id: 2, kpts: alone.kpts });
    expect(r.doc.people[2].src).toBeUndefined();
  });
  it("says why when it is not clear which one to use", () => {
    expect(takePrediction(doc(), [nearA, nearB], null)).toEqual({ why: expect.stringContaining("2 predictions") });
    expect(takePrediction(doc(A), [nearA], null)).toHaveProperty("why");
    expect(takePrediction(doc(A), [], 0)).toHaveProperty("why");
  });
});

it("toSubmit sends pixels, the box and the row, and keeps people who have only a box", () => {
  const boxOnly: EInstance = { id: 3, src: 2, box: [1, 2, 30, 40], kpts: A.kpts.map(() => ({ x: 0, y: 0, v: 0 })) };
  const out = toSubmit([A, boxOnly, { ...B, src: undefined }]);
  expect(out.map((i) => i.src)).toEqual([0, 2, null]);
  expect(out[0].box).toEqual([100, 100, 200, 300]);
  expect(out[0].kpts[0]).toEqual([100, 100, 2]);
  expect(out[1].box).toEqual([1, 2, 30, 40]);
});
