import type { SubmitInstance } from "./api";
import { FLIP_IDX, NUM_KPTS, SKELETON } from "./constants";
import { iou, isUnplaced, type Handle } from "./hits";
import type { History } from "./history";

export interface EKpt { x: number; y: number; v: number; }
export type Box = [number, number, number, number];
export interface EInstance {
  /** Stays the same while the image is open, unlike the place in the list. */
  id: number;
  kpts: EKpt[];
  box: Box | null;
  /** The row of the label file this person came from; none for one added here. */
  src?: number;
}

/** Adding a person point by point. They join `people` with their first point. */
export interface AddState { id: number; idx: number; }

/** Everything the editor changes and undo brings back. */
export interface Doc {
  people: EInstance[];
  /** Predictions already taken over into `people`. */
  used: number[];
  add: AddState | null;
}

export const ADD_ORDER = [0, 1, 2, 5, 13, 9, 6, 14, 10, 4, 12, 8, 3, 11, 7];

const MIN_SIDE = 8;
const BLANK: EKpt = { x: 0, y: 0, v: 0 };

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

const labelled = (kpts: EKpt[]) => kpts.filter((k) => k.v > 0);

// ── The box ───────────────────────────────────────────────────────────────

function fitSide(lo: number, hi: number, margin: number, limit: number): [number, number] {
  const m = (hi - lo) * margin;
  const a = clamp(lo - m, 0, limit), b = clamp(hi + m, 0, limit);
  if (b - a >= MIN_SIDE) return [a, b];
  const start = clamp((a + b - MIN_SIDE) / 2, 0, limit - MIN_SIDE);
  return [start, start + MIN_SIDE];
}

/** The box around the labelled points, with a margin, at least 8 px a side. */
export function fitBox(kpts: EKpt[], W: number, H: number, margin = 0.02): Box | null {
  const on = labelled(kpts);
  if (on.length === 0) return null;
  const xs = on.map((k) => k.x), ys = on.map((k) => k.y);
  const [x1, x2] = fitSide(Math.min(...xs), Math.max(...xs), margin, W);
  const [y1, y2] = fitSide(Math.min(...ys), Math.max(...ys), margin, H);
  return [x1, y1, x2, y2];
}

/** The box, grown if it has to be to hold every labelled point. */
function hold(box: Box, kpts: EKpt[], W: number, H: number): Box {
  const on = labelled(kpts);
  const xs = on.map((k) => k.x), ys = on.map((k) => k.y);
  return [
    clamp(Math.min(box[0], ...xs), 0, W), clamp(Math.min(box[1], ...ys), 0, H),
    clamp(Math.max(box[2], ...xs), 0, W), clamp(Math.max(box[3], ...ys), 0, H),
  ];
}

/** The box says where the person is, so it does not simply shrink to the points.
    Only the sides that rested on the old fit follow the new one. */
function followFit(before: EInstance, kpts: EKpt[], W: number, H: number): Box | null {
  const oldFit = fitBox(before.kpts, W, H), newFit = fitBox(kpts, W, H);
  if (!before.box) return newFit;
  const box: Box = [...before.box];
  if (oldFit && newFit) {
    const near = [0.01 * (box[2] - box[0]), 0.01 * (box[3] - box[1])];
    for (const s of [0, 1, 2, 3]) {
      if (Math.abs(box[s] - oldFit[s]) <= near[s % 2]) box[s] = newFit[s];
    }
  }
  return hold(box, kpts, W, H);
}

export function refit(inst: EInstance, W: number, H: number): EInstance {
  return { ...inst, box: fitBox(inst.kpts, W, H) ?? inst.box };
}

export function dragSides(inst: EInstance, h: Handle, dx: number, dy: number, W: number, H: number): EInstance {
  if (!inst.box) return inst;
  const [x1, y1, x2, y2] = inst.box;
  const on = labelled(inst.kpts);
  const xs = on.map((k) => k.x), ys = on.map((k) => k.y);
  const box: Box = [...inst.box];
  // A side stops at the outermost point: the next move of any point would push it back out anyway.
  if (h.x === 0) box[0] = clamp(Math.min(x1 + dx, x2 - MIN_SIDE, ...xs), 0, W);
  if (h.x === 2) box[2] = clamp(Math.max(x2 + dx, x1 + MIN_SIDE, ...xs), 0, W);
  if (h.y === 1) box[1] = clamp(Math.min(y1 + dy, y2 - MIN_SIDE, ...ys), 0, H);
  if (h.y === 3) box[3] = clamp(Math.max(y2 + dy, y1 + MIN_SIDE, ...ys), 0, H);
  return { ...inst, box };
}

// ── One person ────────────────────────────────────────────────────────────

function setPoint(inst: EInstance, k: number, p: EKpt): EKpt[] {
  return inst.kpts.map((q, i) => i === k ? p : q);
}

/** Moving a point the label calls absent makes it visible: it was put there on purpose. */
export function movePoint(inst: EInstance, k: number, x: number, y: number, W: number, H: number): EInstance {
  const kpts = setPoint(inst, k, { x: clamp(x, 0, W), y: clamp(y, 0, H), v: inst.kpts[k].v || 2 });
  return { ...inst, kpts, box: followFit(inst, kpts, W, H) };
}

/** A starting place for a point that never had one: between its labelled
    neighbours, or a little below the only one. */
function guessPlace(inst: EInstance, k: number): { x: number; y: number } | null {
  const near = SKELETON.filter((e) => e.includes(k)).map(([a, b]) => inst.kpts[a === k ? b : a]).filter((p) => p.v > 0);
  if (near.length > 0) {
    const drop = near.length === 1 && inst.box ? 0.08 * (inst.box[3] - inst.box[1]) : 0;
    return {
      x: near.reduce((s, p) => s + p.x, 0) / near.length,
      y: near.reduce((s, p) => s + p.y, 0) / near.length + drop,
    };
  }
  return inst.box && { x: (inst.box[0] + inst.box[2]) / 2, y: (inst.box[1] + inst.box[3]) / 2 };
}

export function setVis(inst: EInstance, k: number, v: number, W: number, H: number): EInstance {
  const p = inst.kpts[k];
  if (p.v === v) return inst;
  const at = isUnplaced(p) ? guessPlace(inst, k) : p;
  if (!at) return inst;
  const kpts = setPoint(inst, k, { x: clamp(at.x, 0, W), y: clamp(at.y, 0, H), v });
  if (v === 0 && inst.box) return { ...inst, kpts };
  return { ...inst, kpts, box: inst.box ? hold(inst.box, kpts, W, H) : fitBox(kpts, W, H) };
}

/** visible -> occluded -> absent -> visible */
export function cycleVis(inst: EInstance, k: number, W: number, H: number): EInstance {
  return setVis(inst, k, (inst.kpts[k].v + 2) % 3, W, H);
}

function limit(d: number, at: number[], max: number): number {
  if (at.length === 0) return d;
  const lo = -Math.min(...at), hi = max - Math.max(...at);
  return lo > hi ? 0 : clamp(d, lo, hi);
}

/** The whole person, box included, as far as the edge of the image allows. */
export function movePerson(inst: EInstance, dx: number, dy: number, W: number, H: number): EInstance {
  const on = labelled(inst.kpts), b = inst.box;
  const mx = limit(dx, [...on.map((k) => k.x), ...(b ? [b[0], b[2]] : [])], W);
  const my = limit(dy, [...on.map((k) => k.y), ...(b ? [b[1], b[3]] : [])], H);
  const x = (v: number) => clamp(v + mx, 0, W), y = (v: number) => clamp(v + my, 0, H);
  return {
    ...inst,
    kpts: inst.kpts.map((k) => isUnplaced(k) ? k : { x: x(k.x), y: y(k.y), v: k.v }),
    box: b && [x(b[0]), y(b[1]), x(b[2]), y(b[3])],
  };
}

export function swapSides(inst: EInstance): EInstance {
  return { ...inst, kpts: FLIP_IDX.map((k) => inst.kpts[k]) };
}

// ── The document ──────────────────────────────────────────────────────────

export function changePerson(doc: Doc, id: number, f: (inst: EInstance) => EInstance): Doc {
  const old = doc.people.find((i) => i.id === id);
  if (!old) return doc;
  const inst = f(old);
  return inst === old ? doc : { ...doc, people: doc.people.map((i) => i === old ? inst : i) };
}

export function removePerson(doc: Doc, id: number): Doc {
  const add = doc.add?.id === id ? null : doc.add;
  const people = doc.people.filter((i) => i.id !== id);
  if (add === doc.add && people.length === doc.people.length) return doc;
  return { ...doc, people, add };
}

function newId(doc: Doc): number {
  return 1 + Math.max(-1, doc.add?.id ?? -1, ...doc.people.map((i) => i.id));
}

export function startAdd(doc: Doc): Doc {
  return doc.add ? doc : { ...doc, add: { id: newId(doc), idx: 0 } };
}

function nextStep({ id, idx }: AddState): AddState | null {
  return idx + 1 < ADD_ORDER.length ? { id, idx: idx + 1 } : null;
}

export function placeKpt(doc: Doc, x: number, y: number, W: number, H: number): Doc {
  if (!doc.add) return doc;
  const { id, idx } = doc.add;
  const known = doc.people.find((i) => i.id === id);
  const old = known ?? { id, kpts: Array.from({ length: NUM_KPTS }, () => BLANK), box: null };
  const kpts = setPoint(old, ADD_ORDER[idx], { x: clamp(x, 0, W), y: clamp(y, 0, H), v: 2 });
  const inst = { ...old, kpts, box: fitBox(kpts, W, H) };
  return {
    ...doc,
    people: known ? doc.people.map((i) => i === known ? inst : i) : [...doc.people, inst],
    add: nextStep(doc.add),
  };
}

export function skipKpt(doc: Doc): Doc {
  return doc.add ? { ...doc, add: nextStep(doc.add) } : doc;
}

/** Back to the previous point, which loses its place. */
export function stepBack(doc: Doc, W: number, H: number): Doc {
  if (!doc.add || doc.add.idx === 0) return doc;
  const add = { id: doc.add.id, idx: doc.add.idx - 1 };
  const people = doc.people.map((i) => {
    if (i.id !== add.id) return i;
    const kpts = setPoint(i, ADD_ORDER[add.idx], BLANK);
    return { ...i, kpts, box: fitBox(kpts, W, H) };
  });
  return { ...doc, add, people: people.filter((i) => i.id !== add.id || i.box) };
}

/** Ends adding. When nothing was placed, no undo step remains of it either. */
export function stopAdd(h: History<Doc>): History<Doc> {
  if (!h.now.add) return h;
  const prev = h.past[h.past.length - 1];
  if (prev && !prev.add && prev.people === h.now.people && prev.used === h.now.used) {
    return { ...h, past: h.past.slice(0, -1), now: prev, tag: null };
  }
  return { ...h, now: { ...h.now, add: null }, tag: null };
}

// ── Predictions ───────────────────────────────────────────────────────────

export function addPrediction(doc: Doc, pred: EInstance): { doc: Doc; id: number } {
  const id = newId(doc);
  const inst: EInstance = { id, kpts: pred.kpts, box: pred.box };
  return { doc: { ...doc, people: [...doc.people, inst], used: [...doc.used, pred.id] }, id };
}

const SAME_PERSON = 0.3;

/** Puts the prediction that overlaps person `id` best in their place. With nobody
    selected, adds the one prediction that matches nobody. Otherwise says why not. */
export function takePrediction(doc: Doc, preds: EInstance[], id: number | null): { doc: Doc; id: number } | { why: string } {
  if (preds.length === 0) return { why: "There is no prediction to use." };
  const person = doc.people.find((i) => i.id === id);
  if (!person) {
    const free = preds.filter((p) => doc.people.every((i) => iou(i.box, p.box) < SAME_PERSON));
    if (free.length === 1) return addPrediction(doc, free[0]);
    return {
      why: free.length === 0
        ? "Every prediction matches somebody already. Select a person to replace them."
        : `${free.length} predictions match nobody. Add the right one from the list.`,
    };
  }
  const score = (p: EInstance) => iou(person.box, p.box);
  // A neighbour's prediction overlaps this person too, but overlaps the neighbour more.
  const mine = preds.filter((p) => score(p) > 0 && doc.people.every((i) => iou(i.box, p.box) <= score(p)));
  if (mine.length === 0) return { why: "No prediction overlaps this person." };
  const best = mine.reduce((a, b) => score(b) > score(a) ? b : a);
  const next = changePerson(doc, person.id, (i) => ({ ...i, kpts: best.kpts, box: best.box }));
  return { doc: { ...next, used: [...doc.used, best.id] }, id: person.id };
}

// ── Saving ────────────────────────────────────────────────────────────────

export function isChanged(people: EInstance[], before: EInstance[]): boolean {
  return people.length !== before.length || people.some((i, n) => i !== before[n]);
}

export function toSubmit(people: EInstance[]): SubmitInstance[] {
  return people.filter((i) => i.box).map((i) => ({
    kpts: i.kpts.map((k) => [k.x, k.y, k.v]), box: i.box, src: i.src ?? null,
  }));
}
