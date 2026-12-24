import type { Box, EInstance } from "./editor";

/** A person, and one of their keypoints (-1: the person as a whole). */
export interface Sel { id: number; k: number; }

/** Which sides of a box a drag moves, as indexes into Box. */
export interface Handle { x: 0 | 2 | null; y: 1 | 3 | null; }

/** A place on the picture where the model has a point: a click there takes it.
    `id` is the labelled person it is about, or the person only the model sees. */
export interface Mark { id: number; k: number; x: number; y: number; }

export type Hit =
  | { kind: "point" | "mark"; id: number; k: number }
  | { kind: "side"; id: number; handle: Handle };

/** Small people get small dots, or the dots would cover the pose. */
export function dotRadius(box: Box | null, scale: number): number {
  if (!box) return 4;
  const size = Math.max(box[2] - box[0], box[3] - box[1]) * scale;
  return Math.min(4.5, Math.max(2, size / 60));
}

/** An absent point that never had a place. It is written as 0 0 0, which is not a position. */
export function isUnplaced(k: { x: number; y: number; v: number }): boolean {
  return k.v === 0 && k.x === 0 && k.y === 0;
}

export function pointInBox(box: Box, ix: number, iy: number): boolean {
  const x1 = Math.min(box[0], box[2]), x2 = Math.max(box[0], box[2]);
  const y1 = Math.min(box[1], box[3]), y2 = Math.max(box[1], box[3]);
  return x1 <= ix && ix <= x2 && y1 <= iy && iy <= y2;
}

/** The person whose box holds the point; the smallest box when several do. */
export function hitInstance(people: EInstance[], ix: number, iy: number): number | null {
  let best: number | null = null;
  let bestArea = Infinity;
  for (const { id, box } of people) {
    if (!box || !pointInBox(box, ix, iy)) continue;
    const area = Math.abs((box[2] - box[0]) * (box[3] - box[1]));
    if (area < bestArea) { bestArea = area; best = id; }
  }
  return best;
}

type Near = Sel & { d: number };

/** The nearest one within `px` screen pixels, and how far away it is, also in those. */
function nearest(marks: Mark[], ix: number, iy: number, scale: number, px: number): Near | null {
  let best: Near | null = null;
  for (const { id, k, x, y } of marks) {
    const d = Math.hypot(x - ix, y - iy) * scale;
    if (d < (best?.d ?? px)) best = { id, k, d };
  }
  return best;
}

/** `absent`: also points the label calls absent, as long as they have a place. */
export function nearestKpt(people: EInstance[], ix: number, iy: number, scale: number, absent = true): Near | null {
  const points = people.flatMap(({ id, kpts }) => kpts.flatMap((p, k) =>
    p.v > 0 || (absent && !isUnplaced(p)) ? [{ id, k, x: p.x, y: p.y }] : []));
  return nearest(points, ix, iy, scale, 15);
}

/** The side or corner of `box` within `tol` of the point. */
export function handleAt(box: Box, ix: number, iy: number, tol: number): (Handle & { d: number }) | null {
  const [x1, y1, x2, y2] = box;
  if (ix < x1 - tol || ix > x2 + tol || iy < y1 - tol || iy > y2 + tol) return null;
  const dx = Math.min(Math.abs(ix - x1), Math.abs(ix - x2));
  const dy = Math.min(Math.abs(iy - y1), Math.abs(iy - y2));
  if (dx > tol && dy > tol) return null;
  return {
    x: dx > tol ? null : Math.abs(ix - x1) < Math.abs(ix - x2) ? 0 : 2,
    y: dy > tol ? null : Math.abs(iy - y1) < Math.abs(iy - y2) ? 1 : 3,
    d: Math.min(dx, dy),
  };
}

const ON_DOT = 5, ON_SIDE = 6, ON_MARK = 8;

/** What a press at this place is about: a keypoint of anyone, a box side of the
    selected person, or one of the `marks`. A tight box runs right next to its
    outermost points, and the model's point is often close to the labelled one, so
    the nearest wins; on the dot itself it is always the dot. `absent`: absent
    points are on the screen too. */
export function pick(people: EInstance[], selId: number | null, ix: number, iy: number, scale: number,
                     marks: Mark[] = [], absent = true): Hit | null {
  const point = nearestKpt(people, ix, iy, scale, absent);
  const box = people.find((i) => i.id === selId)?.box;
  const side = box ? handleAt(box, ix, iy, ON_SIDE / scale) : null;
  const mark = nearest(marks, ix, iy, scale, ON_MARK);
  if (mark && mark.d <= (point?.d ?? Infinity) && !onLabel(people, point, scale)
      && (mark.d <= ON_DOT || !side || mark.d <= side.d * scale)) {
    return { kind: "mark", id: mark.id, k: mark.k };
  }
  if (side && selId !== null && (!point || (point.d > ON_DOT && point.d > side.d * scale))) {
    return { kind: "side", id: selId, handle: { x: side.x, y: side.y } };
  }
  return point && { kind: "point", id: point.id, k: point.k };
}

/** On the drawn dot of a point that is labelled. */
function onLabel(people: EInstance[], at: Near | null, scale: number): boolean {
  const inst = at && people.find((i) => i.id === at.id);
  return Boolean(at && inst && inst.kpts[at.k].v > 0 && at.d <= dotRadius(inst.box, scale) + 1);
}

export function iou(a: Box | null, b: Box | null): number {
  if (!a || !b) return 0;
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  const area = (r: Box) => (r[2] - r[0]) * (r[3] - r[1]);
  return (w * h) / (area(a) + area(b) - w * h);
}
