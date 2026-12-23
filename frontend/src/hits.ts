import type { Box, EInstance } from "./editor";

/** A person, and one of their keypoints (-1: the person as a whole). */
export interface Sel { id: number; k: number; }

/** Which sides of a box a drag moves, as indexes into Box. */
export interface Handle { x: 0 | 2 | null; y: 1 | 3 | null; }

export type Hit = { kind: "point"; id: number; k: number } | { kind: "side"; id: number; handle: Handle };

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

export function nearestKpt(people: EInstance[], ix: number, iy: number, scale: number,
                           thresholdPx = 15): (Sel & { d: number }) | null {
  let best: (Sel & { d: number }) | null = null;
  let bestD = thresholdPx / scale;
  for (const { id, kpts } of people) {
    kpts.forEach((kp, k) => {
      if (isUnplaced(kp)) return;
      const d = Math.hypot(kp.x - ix, kp.y - iy);
      if (d < bestD) { bestD = d; best = { id, k, d: d * scale }; }
    });
  }
  return best;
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

const ON_DOT = 5, ON_SIDE = 6;

/** What a press at this place grabs: a keypoint of anyone, or a box side of the
    selected person. A tight box runs right next to its outermost points, so
    whichever is nearer wins, and a press on the dot itself always takes the dot. */
export function pick(people: EInstance[], selId: number | null, ix: number, iy: number, scale: number): Hit | null {
  const point = nearestKpt(people, ix, iy, scale);
  const box = people.find((i) => i.id === selId)?.box;
  const side = box ? handleAt(box, ix, iy, ON_SIDE / scale) : null;
  if (side && selId !== null && (!point || (point.d > ON_DOT && point.d > side.d * scale))) {
    return { kind: "side", id: selId, handle: { x: side.x, y: side.y } };
  }
  return point && { kind: "point", id: point.id, k: point.k };
}

export function iou(a: Box | null, b: Box | null): number {
  if (!a || !b) return 0;
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  if (w <= 0 || h <= 0) return 0;
  const area = (r: Box) => (r[2] - r[0]) * (r[3] - r[1]);
  return (w * h) / (area(a) + area(b) - w * h);
}
