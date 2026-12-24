import { KPT_FULL_NAMES } from "./constants";
import { addPerson, changePerson, movePoint, type Doc, type EInstance, type EKpt } from "./editor";
import { iou, type Mark, type Sel } from "./hits";
import type { PredInstance } from "./prediction";

/** Less overlap than this is not the same person. */
const SAME_PERSON = 0.3;
/** How sure the model has to be of somebody the labels do not have, or of a whole other pose. */
const EXTRA_CONF = 0.5;
/** A point is elsewhere when it is off by this part of the person's longer side, and by this many pixels. */
export const FAR = 0.1;
const FAR_PX = 4;
/** With more points than this in dispute it is another pose, not a few corrections. */
export const FEW = 5;

/** What the model thinks of one labelled person. */
export type Verdict =
  /** `own`: it does not agree, but only about points the user has changed. */
  | { kind: "same"; own: boolean }
  | { kind: "points"; points: number[]; pred: PredInstance }
  | { kind: "pose"; pred: PredInstance }
  /** It has another pose, but is not sure of it. */
  | { kind: "weak" }
  | { kind: "unseen" };

export interface Suggestions {
  /** By the id of the labelled person. */
  verdicts: ReadonlyMap<number, Verdict>;
  /** People only the model sees. */
  extra: PredInstance[];
}

/** One to one, the best overlap first. By the id of the labelled person. */
function match(people: EInstance[], preds: PredInstance[]): Map<number, PredInstance> {
  const pairs = people.flatMap(({ id, box }) => preds.map((pred) => ({ id, pred, overlap: iou(box, pred.box) })))
    .filter((p) => p.overlap >= SAME_PERSON).sort((a, b) => b.overlap - a.overlap);
  const found = new Map<number, PredInstance>(), taken = new Set<PredInstance>();
  for (const { id, pred } of pairs) {
    if (found.has(id) || taken.has(pred)) continue;
    found.set(id, pred);
    taken.add(pred);
  }
  return found;
}

const samePlace = (a: EKpt, b: EKpt) => a.x === b.x && a.y === b.y && a.v === b.v;

function judge(inst: EInstance, pred: PredInstance | undefined, before: EInstance | undefined): Verdict {
  // The box from before, so that taking one point does not put another in dispute.
  const box = before?.box ?? inst.box;
  if (!pred || !box) return { kind: "unseen" };
  const [x1, y1, x2, y2] = box;
  const far = Math.max(FAR * Math.max(x2 - x1, y2 - y1), FAR_PX);
  const differ = inst.kpts.flatMap((at, k) => {
    const to = pred.kpts[k];
    return to.v === 2 && (at.v === 0 || Math.hypot(to.x - at.x, to.y - at.y) > far) ? [k] : [];
  });
  const points = differ.filter((k) => before && samePlace(inst.kpts[k], before.kpts[k]));
  if (points.length === 0) return { kind: "same", own: differ.length > 0 };
  if (points.length <= FEW) return { kind: "points", points, pred };
  return pred.conf >= EXTRA_CONF ? { kind: "pose", pred } : { kind: "weak" };
}

/** Where the model disagrees with the labels as they are now. `original`: the
    people as they were when the image was opened. The user has the last word: what
    was changed since is not argued with, and who was deleted is not offered again. */
export function compare(people: EInstance[], preds: PredInstance[], original: EInstance[]): Suggestions {
  const now = match(people, preds);
  const settled = new Set(now.values());
  for (const [id, pred] of match(original, preds)) {
    if (!people.some((i) => i.id === id)) settled.add(pred);
  }
  return {
    verdicts: new Map(people.map((i) => [i.id, judge(i, now.get(i.id), original.find((o) => o.id === i.id))])),
    extra: preds.filter((p) => p.conf >= EXTRA_CONF && !settled.has(p)),
  };
}

/** Everybody there is something to take for, in the order of the list. */
export function takeable(s: Suggestions): number[] {
  const labelled = [...s.verdicts].filter(([, v]) => v.kind === "points" || v.kind === "pose");
  return [...labelled.map(([id]) => id), ...s.extra.map((p) => p.id)];
}

/** Whose suggestion P takes: that of person `at`, or else the next one in the list. */
export function nextToTake(s: Suggestions, at: number | null): number | null {
  const all = [...s.verdicts.keys(), ...s.extra.map((p) => p.id)];
  const from = at === null ? 0 : Math.max(0, all.indexOf(at));
  const can = takeable(s);
  return [...all.slice(from), ...all.slice(0, from)].find((id) => can.includes(id)) ?? null;
}

/** What a click can take: the points in dispute, and all points of extra people.
    `people`: those that can be seen. */
export function marksOf(s: Suggestions, people: EInstance[]): Mark[] {
  const mark = (id: number, pred: PredInstance, k: number): Mark => ({ id, k, x: pred.kpts[k].x, y: pred.kpts[k].y });
  const points = people.flatMap(({ id }) => {
    const v = s.verdicts.get(id);
    return v?.kind === "points" ? v.points.map((k) => mark(id, v.pred, k)) : [];
  });
  const extra = s.extra.flatMap((p) => p.kpts.flatMap((q, k) => q.v > 0 ? [mark(p.id, p, k)] : []));
  return [...points, ...extra];
}

/** What the cursor says on a mark. */
export function markText({ id, k }: Sel): string {
  return id < 0 ? "Only the model sees them. Click to add." : `${KPT_FULL_NAMES[k]}: the model has it here. Click to take it.`;
}

/** What to take: one point of a person, with `k` -1 all the model has for them,
    "next" as nextToTake says, or "all" on the image. */
export type Wish = Sel | "next" | "all";

/** What to say when there is nothing. */
export const NOTHING = "The model has nothing more to suggest.";

/** The labels after that, who to select, and what happened in words. */
export interface Taken { doc: Doc; sel: Sel | null; text: string; }

const nameOf = (doc: Doc, id: number) => `Player ${doc.people.findIndex((i) => i.id === id) + 1}`;

/** The points move as if the user had moved them; only a whole pose brings its box. */
function takeOne(doc: Doc, s: Suggestions, { id, k }: Sel, W: number, H: number): Taken | null {
  const extra = s.extra.find((p) => p.id === id);
  if (extra) {
    const added = addPerson(doc, extra);
    return { doc: added.doc, sel: { id: added.id, k: -1 }, text: `${nameOf(added.doc, added.id)} added` };
  }
  const v = s.verdicts.get(id), who = nameOf(doc, id);
  if (v?.kind === "pose") {
    const next = changePerson(doc, id, (i) => ({ ...i, kpts: v.pred.kpts, box: v.pred.box }));
    return { doc: next, sel: { id, k: -1 }, text: `${who}: the model's pose taken` };
  }
  if (v?.kind !== "points") return null;
  const points = v.points.filter((p) => k < 0 || p === k), to = v.pred.kpts;
  const next = changePerson(doc, id, (inst) =>
    points.reduce((i, p) => movePoint(i, p, to[p].x, to[p].y, W, H), inst));
  const what = points.length === 1 ? KPT_FULL_NAMES[points[0]].toLowerCase() : `${points.length} points`;
  return { doc: next, sel: { id, k }, text: `${who}: ${what} taken` };
}

/** Null when there is nothing to take. `at`: the selected person. */
export function take(doc: Doc, s: Suggestions, wish: Wish, at: number | null, W: number, H: number): Taken | null {
  const all = takeable(s);
  if (wish === "all" && all.length > 1) {
    const next = all.reduce((d, id) => takeOne(d, s, { id, k: -1 }, W, H)?.doc ?? d, doc);
    return { doc: next, sel: null, text: `All ${all.length} suggestions taken` };
  }
  if (typeof wish !== "string") return takeOne(doc, s, wish, W, H);
  const id = nextToTake(s, at);
  return id === null ? null : takeOne(doc, s, { id, k: -1 }, W, H);
}
