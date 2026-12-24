import { describe, it, expect } from "vitest";
import { toSubmit, type Box, type Doc, type EInstance } from "./editor";
import { type PredInstance } from "./prediction";
import { compare, marksOf, nextToTake, take, takeable, type Verdict } from "./suggest";

const W = 640, H = 480;

/** 15 points on the diagonal of the box, which holds them with some room. */
function person(id: number, [x1, y1, x2, y2]: Box, v = 2): EInstance {
  return {
    id, src: id, box: [x1, y1, x2, y2],
    kpts: Array.from({ length: 15 }, (_, i) => ({ x: x1 + 10 + i * (x2 - x1 - 20) / 14, y: y1 + 10 + i * (y2 - y1 - 20) / 14, v })),
  };
}
/** The model's version of somebody: the same, with some points moved by (dx, 0). */
function seen(id: number, like: EInstance, moved: number[] = [], dx = 50, conf = 0.9): PredInstance {
  return { id, conf, box: like.box!, kpts: like.kpts.map((k, i) => moved.includes(i) ? { ...k, x: k.x + dx } : { ...k }) };
}
const A = person(0, [100, 100, 200, 300]), B = person(1, [300, 100, 400, 300]);
const doc = (...people: EInstance[]): Doc => ({ people, add: null });
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
function verdict(people: EInstance[], preds: PredInstance[], id = 0, original = people): Verdict {
  return compare(people, preds, original).verdicts.get(id)!;
}

describe("compare: one person", () => {
  it("agrees with the same pose", () => {
    expect(verdict([A], [seen(-1, A)])).toEqual({ kind: "same", own: false });
  });

  it("names up to 5 points that are elsewhere; more is another pose", () => {
    expect(verdict([A], [seen(-1, A, [3, 7])])).toMatchObject({ kind: "points", points: [3, 7] });
    expect(verdict([A], [seen(-1, A, range(5))]).kind).toBe("points");
    expect(verdict([A], [seen(-1, A, range(6))]).kind).toBe("pose");
  });

  it("offers another pose only when the model is sure of the person; single points it is sure of count anyway", () => {
    expect(verdict([A], [seen(-1, A, range(6), 50, 0.5)]).kind).toBe("pose");
    const weak = [seen(-1, A, range(6), 50, 0.49)];
    expect(verdict([A], weak).kind).toBe("weak");
    expect(takeable(compare([A], weak, [A]))).toEqual([]);
    expect(verdict([A], [seen(-1, A, range(5), 50, 0.2)]).kind).toBe("points");
  });

  it("elsewhere is 10% of the longer side, and never less than 4 px", () => {
    expect(verdict([A], [seen(-1, A, [3], 20)]).kind).toBe("same");
    expect(verdict([A], [seen(-1, A, [3], 20.5)]).kind).toBe("points");
    const small = person(0, [100, 100, 115, 130]);
    expect(verdict([small], [seen(-1, small, [3], 4)]).kind).toBe("same");
    expect(verdict([small], [seen(-1, small, [3], 4.5)]).kind).toBe("points");
  });

  it("disputes an absent point wherever it is, but only when the model is sure", () => {
    const some = { ...A, kpts: A.kpts.map((k, i) => i === 4 ? { x: 0, y: 0, v: 0 } : k) };
    expect(verdict([some], [seen(-1, A)])).toMatchObject({ kind: "points", points: [4] });
    const unsure = seen(-1, A, [3]);
    unsure.kpts[3].v = 1; unsure.kpts[4].v = 1;
    expect(verdict([some], [unsure]).kind).toBe("same");
  });

  it("does not mind an occluded point that is in its place", () => {
    expect(verdict([person(0, A.box!, 1)], [seen(-1, A)]).kind).toBe("same");
  });

  it("says when the model sees nobody there", () => {
    expect(verdict([A], []).kind).toBe("unseen");
    expect(verdict([A], [seen(-1, B)]).kind).toBe("unseen");
    expect(verdict([{ ...A, box: null }], [seen(-1, A)]).kind).toBe("unseen");
  });
});

describe("compare: several people", () => {
  it("matches one to one, the best overlap first, whatever the order", () => {
    const left = person(0, [100, 100, 200, 300]), right = person(1, [130, 100, 230, 300]);
    const preds = [seen(-1, right), seen(-2, left)];
    const s = compare([left, right], preds, [left, right]);
    expect([...s.verdicts.values()].map((v) => v.kind)).toEqual(["same", "same"]);
    expect(s.extra).toEqual([]);
    // Alone, the prediction of the neighbour is not taken for a second opinion on both.
    const one = compare([left, right], [seen(-1, right)], [left, right]);
    expect([...one.verdicts.values()].map((v) => v.kind)).toEqual(["unseen", "same"]);
  });

  it("offers people the labels do not have, if the model is sure enough", () => {
    const preds = [seen(-1, A), seen(-2, B, [], 0, 0.5), seen(-3, person(9, [500, 100, 600, 300]), [], 0, 0.49)];
    expect(compare([A], preds, [A]).extra.map((p) => p.id)).toEqual([-2]);
  });
});

describe("compare: the user has the last word", () => {
  const pred = seen(-1, A, [3, 7]);
  const change = (k: number, more: object) => ({ ...A, kpts: A.kpts.map((p, i) => i === k ? { ...p, ...more } : p) });

  it("a moved point is not argued with, nor one declared absent", () => {
    expect(verdict([change(3, { y: 5 })], [pred], 0, [A])).toMatchObject({ points: [7] });
    expect(verdict([change(3, { v: 0 })], [pred], 0, [A])).toMatchObject({ points: [7] });
    expect(verdict([change(5, { v: 0 })], [pred], 0, [A])).toMatchObject({ points: [3, 7] });
  });

  it("tells agreement from a change by the user", () => {
    const own = change(3, { y: 5 });
    expect(verdict([own], [seen(-1, A, [3])], 0, [A])).toEqual({ kind: "same", own: true });
  });

  it("the argument is back after an undo", () => {
    expect(verdict([{ ...A }], [pred], 0, [A])).toMatchObject({ points: [3, 7] });
  });

  it("somebody who was deleted is not offered again", () => {
    expect(compare([B], [seen(-1, A), seen(-2, B)], [A, B]).extra).toEqual([]);
  });

  it("nor when somebody else was added since", () => {
    const preds = [seen(-1, A), seen(-2, B)];
    const { doc: now } = take(doc(), compare([], preds, [A]), { id: -2, k: -1 }, null, W, H)!;
    expect(takeable(compare(now.people, preds, [A]))).toEqual([]);
  });

  it("somebody who was added matches the prediction by themselves", () => {
    const s = compare([A, { ...B, src: undefined }], [seen(-1, A), seen(-2, B, [1])], [A]);
    expect(s.extra).toEqual([]);
    expect(s.verdicts.get(1)).toEqual({ kind: "same", own: true });
  });
});

describe("what P takes", () => {
  const s = compare([A, B], [seen(-1, A), seen(-2, B, [3]), seen(-3, person(9, [500, 100, 600, 300]))], [A, B]);

  it("the selected person's, then the next one's in the list, round and round", () => {
    expect(takeable(s)).toEqual([1, -3]);
    expect(nextToTake(s, null)).toBe(1);
    expect(nextToTake(s, 0)).toBe(1);
    expect(nextToTake(s, 1)).toBe(1);
    expect(nextToTake(s, -3)).toBe(-3);
    expect(nextToTake(s, 77)).toBe(1); // somebody who is gone
    expect(nextToTake(compare([A], [seen(-1, A)], [A]), 0)).toBeNull();
  });

  it("from the last one it goes on with the first", () => {
    const t = compare([A, B], [seen(-1, A, [3]), seen(-2, B)], [A, B]);
    expect(nextToTake(t, 1)).toBe(0);
  });
});

describe("take", () => {
  it("moves the points that differ and leaves the rest, the row and the others alone", () => {
    const people = [A, B], preds = [seen(-1, A, [3, 7]), seen(-2, B)];
    const r = take(doc(...people), compare(people, preds, people), "next", null, W, H)!;
    const [a, b] = r.doc.people;
    expect(b).toBe(B);
    expect(a.src).toBe(0);
    expect(a.kpts[3].x).toBe(A.kpts[3].x + 50);
    expect(a.kpts.filter((k, i) => k !== A.kpts[i])).toHaveLength(2);
    expect(r.sel).toEqual({ id: 0, k: -1 });
    expect(r.text).toBe("Player 1: 2 points taken");
    expect(compare(r.doc.people, preds, people).verdicts.get(0)).toEqual({ kind: "same", own: false });
  });

  it("takes one point, keeps its visibility, and makes an absent one visible", () => {
    const mine = { ...A, kpts: A.kpts.map((k, i) => i === 3 ? { ...k, v: 1 } : i === 7 ? { x: 0, y: 0, v: 0 } : k) };
    const pred = seen(-1, A, [3]);
    const s = compare([mine], [pred], [mine]);
    const one = take(doc(mine), s, { id: 0, k: 3 }, null, W, H)!;
    expect(one.doc.people[0].kpts[3]).toEqual({ ...pred.kpts[3], v: 1 });
    expect(one.doc.people[0].kpts[7]).toBe(mine.kpts[7]);
    expect(one.sel).toEqual({ id: 0, k: 3 });
    expect(one.text).toBe("Player 1: left shoulder taken");
    const all = take(doc(mine), s, { id: 0, k: -1 }, null, W, H)!;
    expect(all.doc.people[0].kpts[7]).toEqual({ ...pred.kpts[7], v: 2 });
  });

  it("follows the ordinary rules for the box", () => {
    const out = take(doc(A), compare([A], [seen(-1, A, [14], 60)], [A]), "next", null, W, H)!.doc.people[0];
    expect(out.box).toEqual([100, 100, out.kpts[14].x, 300]); // grown to hold the point, no more
  });

  it("does not put another point in dispute by changing the box", () => {
    // The label's own foot is far down, the model's is not: the box gets a lot shorter.
    const long = { ...A, box: [100, 100, 200, 460] as Box, kpts: A.kpts.map((k, i) => i === 9 ? { ...k, y: 452 } : k) };
    const pred: PredInstance = { ...seen(-1, A, [4], 30), box: A.box! };
    const after = take(doc(long), compare([long], [pred], [long]), "next", null, W, H)!.doc.people;
    expect(compare(after, [pred], [long]).verdicts.get(0)!.kind).toBe("same");
  });

  it("another pose comes with the model's box and keeps the row", () => {
    const pred = { ...seen(-1, A, range(15), 20.5), box: [90, 90, 230, 310] as Box };
    const r = take(doc(A), compare([A], [pred], [A]), "next", null, W, H)!;
    expect(r.doc.people).toEqual([{ id: 0, src: 0, kpts: pred.kpts, box: pred.box }]);
  });

  it("adds a person as a new row", () => {
    const pred = seen(-5, B);
    const r = take(doc(A), compare([A], [seen(-1, A), pred], [A]), { id: -5, k: 7 }, null, W, H)!;
    const { id } = r.doc.people[1];
    expect(r.doc.people[1]).toEqual({ id, kpts: pred.kpts, box: pred.box });
    expect(r.sel).toEqual({ id, k: -1 });
    expect(r.text).toBe("Player 2 added");
    expect(toSubmit(r.doc.people).map((i) => i.src)).toEqual([0, null]);
  });

  it("all: everybody at once, and nothing is left", () => {
    const preds = [seen(-1, A, [3]), seen(-2, B, range(9)), seen(-3, person(9, [500, 100, 600, 300]))];
    const r = take(doc(A, B), compare([A, B], preds, [A, B]), "all", 1, W, H)!;
    expect(r.doc.people).toHaveLength(3);
    expect(r).toMatchObject({ sel: null, text: "All 3 suggestions taken" });
    expect(takeable(compare(r.doc.people, preds, [A, B]))).toEqual([]);
  });

  it("is null when there is nothing", () => {
    const s = compare([A, B], [seen(-1, A)], [A, B]);
    for (const wish of ["next", "all", { id: 0, k: -1 }, { id: 1, k: 3 }, { id: 9, k: -1 }] as const) {
      expect(take(doc(A, B), s, wish, 0, W, H)).toBeNull();
    }
  });
});

it("marksOf: the points in dispute of those who can be seen, and all points of extra people", () => {
  const extra = seen(-3, person(9, [500, 100, 600, 300]));
  extra.kpts[0].v = 0;
  const s = compare([A, B], [seen(-1, A, [3]), seen(-2, B, range(9)), extra], [A, B]);
  const at = (people: EInstance[]) => marksOf(s, people).map((m) => `${m.id}:${m.k}`);
  expect(at([A, B])).toEqual(["0:3", ...range(14).map((k) => `-3:${k + 1}`)]);
  expect(at([B])).not.toContain("0:3");
  expect(marksOf(s, [A])[0]).toEqual({ id: 0, k: 3, x: A.kpts[3].x + 50, y: A.kpts[3].y });
});
