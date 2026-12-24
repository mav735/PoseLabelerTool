import { describe as group, expect, it } from "vitest";
import { FLIP_IDX } from "./constants";
import { around, describe, differences, headline, seenBy } from "./disputes";
import { denormGT } from "./render";
import type { CheckAnswer, CheckInfo, Instance, Kpt } from "./types";

const kpts = (over: Record<number, Kpt> = {}): Kpt[] => Array.from({ length: 15 }, (_, k) => over[k] ?? [0.1 + 0.05 * k, 0.4, 2]);
const person = (over: Record<number, Kpt> = {}, cx = 0.5): Instance => ({ cx, cy: 0.5, w: 0.2, h: 0.4, kpts: kpts(over) });
const NONE = { missing: [], extra: [], points: [] };

function check(first: Partial<CheckAnswer>, second: Partial<CheckAnswer>, result: Partial<CheckInfo["result"]> = {}): CheckInfo {
  const answer = { action: "keep" as const, instances: [person()], comment: "" };
  return {
    id: 1, stem: "100", width: 1000, height: 500, status: "disputed",
    first: { user: "anna", ...answer, ...first }, second: { user: "ben", ...answer, ...second }, result: { ...NONE, ...result },
  };
}
const points = (ks: number[], first = 0, second = 0) => ks.map((k) => ({ first, second, k, d: 0.2 }));
const say = (c: CheckInfo) => headline(c, differences(c));

group("differences", () => {
  it("puts the points of a person together, in the order of the first answer, and the new people last", () => {
    const all = differences(check({}, {}, { missing: [1], extra: [0], points: [...points([7], 2, 1), ...points([3, 4], 0, 2), ...points([8], 2, 1)] }));
    expect(all).toEqual([
      { first: 0, second: 2, points: [3, 4] }, { first: 1, second: null, points: [] },
      { first: 2, second: 1, points: [7, 8] }, { first: null, second: 0, points: [] },
    ]);
    expect(seenBy("second", all).map((d) => [d.own, d.other])).toEqual([[2, 0], [null, 1], [1, 2], [0, null]]);
  });

  it("compares no labels with a dropped image or a question", () => {
    expect(differences(check({}, { action: "drop" }, { missing: [0] }))).toEqual([]);
    expect(differences(check({}, { action: "unsure" }, { missing: [0] }))).toEqual([]);
  });

  it("frames people as both answers have them", () => {
    const first = denormGT([person()], 1000, 500), second = denormGT([person({}, 0.6)], 1000, 500);
    const box = (d: object) => around([{ first: null, second: null, points: [], ...d }], first, second)?.map(Math.round);
    expect(box({ first: 0, second: 0 })).toEqual([400, 150, 700, 350]);
    expect(box({ second: 0 })).toEqual([500, 150, 700, 350]);
    expect(box({ first: 5 })).toBeUndefined();      // the labels are not those that were compared
    expect(around([], first, second)).toBeNull();
  });
});

group("the difference in words", () => {
  const two = { instances: [person(), person({}, 0.2)] };
  it.each<[string, CheckInfo, string]>([
    ["one point", check({}, {}, { points: points([7]) }), "The left wrist is in another place."],
    ["some points, and one that only one has",
      check({}, { instances: [person({ 0: [0, 0, 0] })] }, { points: points([0, 7, 11]) }),
      "The left wrist and left elbow are in other places; only anna has the head."],
    ["points only the second one has", check({ instances: [person({ 9: [0, 0, 0] })] }, {}, { points: points([9]) }), "Only ben has the left foot."],
    ["a point of one among several", check(two, two, { points: points([7], 1, 1) }), "Player 2: the left wrist is in another place."],
    ["another pose", check({}, {}, { points: points([1, 2, 3, 4, 5, 6]) }), "A different pose, 6 points differ."],
    ["a person less", check(two, {}, { missing: [1] }), "Only anna has player 2."],
    ["a person more", check({}, two, { extra: [1] }), "Only ben has one more person."],
    ["nobody in one of them", check(two, { action: "clear", instances: [] }, { missing: [0, 1] }), "anna labelled 2 people, ben nobody."],
    ["several people", check(two, two, { missing: [1], extra: [1] }), "2 people differ."],
    ["a drop", check({}, { action: "drop" }), "ben would drop this image."],
    ["a question", check({}, { action: "unsure", comment: "a scarecrow?" }), "ben was not sure: a scarecrow?"],
    ["a question without words", check({}, { action: "unsure" }), "ben was not sure about this image."],
    ["a long name", check({}, { action: "drop", user: "maximilian_oberhauser_the_second" }), "maximilian_oberhaus… would drop this image."],
    ["the labels changed since", check({}, {}), "The two answers do not differ any more."],
  ])("%s", (_name, c, text) => expect(say(c)).toBe(text));

  it("recognises left and right exchanged, which looks almost the same", () => {
    const a = person(), b = { ...a, kpts: FLIP_IDX.map((k) => a.kpts[k]) };
    b.kpts[0] = [0.9, 0.9, 2];
    const c = check({ instances: [a] }, { instances: [b] }, { points: points([3, 4, 7, 8]) });
    expect(say(c)).toBe("Left and right are swapped, 4 points differ.");
    expect(describe({ first: 0, second: 0, points: [3, 4, 7, 0] }, c)).not.toMatch(/swapped/);   // the head has no other side
  });
});
