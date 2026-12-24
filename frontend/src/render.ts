import { ABSENT_COLOR, GT_COLOR, KPT_FULL_NAMES, KPT_NAMES, KPT_SIDE, PRED_COLOR, SIDE_COLORS, SKELETON } from "./constants";
import type { Box, EInstance } from "./editor";
import { dotRadius, isUnplaced, type Sel } from "./hits";
import { FEW, type Suggestions } from "./suggest";
import { imageToScreen, type Transform } from "./transform";
import type { Instance } from "./types";

export const SEL_BOX_COLOR = "rgb(45,212,191)";
const OUTLINE = "rgba(0,0,0,0.75)";
/** Under thin dashes, which a full outline would swallow. */
const SHADE = "rgba(0,0,0,0.4)";
/** Strength of everybody else while one person is selected. */
const DIM = 0.4;
/** Strength of somebody only the model sees, next to that of a label. */
const PALE = 0.65;

/** The label file's people in pixels. Their ids are their places in the list. */
export function denormGT(instances: Instance[], w: number, h: number): EInstance[] {
  return instances.map((inst, id) => ({
    id,
    src: inst.src,
    kpts: inst.kpts.map(([x, y, v]) => ({ x: x * w, y: y * h, v })),
    box: [
      (inst.cx - inst.w / 2) * w, (inst.cy - inst.h / 2) * h,
      (inst.cx + inst.w / 2) * w, (inst.cy + inst.h / 2) * h,
    ],
  }));
}

type Ctx = CanvasRenderingContext2D;
type Pt = { x: number; y: number };

function disc(ctx: Ctx, p: Pt, r: number, color: string) {
  ctx.fillStyle = color;
  ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.fill();
}

function ring(ctx: Ctx, p: Pt, r: number, width: number, color: string) {
  ctx.strokeStyle = color; ctx.lineWidth = width;
  ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.stroke();
}

/** Visible: filled. Occluded: a ring. Absent: a small grey dot. */
function drawDot(ctx: Ctx, p: Pt, r: number, v: number, color: string) {
  if (v === 0) { disc(ctx, p, r * 0.7 + 1, OUTLINE); disc(ctx, p, r * 0.7, ABSENT_COLOR); return; }
  disc(ctx, p, r + 1, OUTLINE);
  if (v === 2) disc(ctx, p, r, color);
  else ring(ctx, p, r - 0.25, 1.5, color);
}

function drawBox(ctx: Ctx, t: Transform, box: Box, color: string, width: number) {
  const a = imageToScreen(t, box[0], box[1]), b = imageToScreen(t, box[2], box[3]);
  for (const [c, w] of [[OUTLINE, width + 2], [color, width]] as const) {
    ctx.strokeStyle = c; ctx.lineWidth = w;
    ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
  }
}

function drawHandles(ctx: Ctx, t: Transform, box: Box) {
  const a = imageToScreen(t, box[0], box[1]), b = imageToScreen(t, box[2], box[3]);
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const at = [[a.x, a.y], [b.x, a.y], [a.x, b.y], [b.x, b.y]];
  // On a small box the middle ones would hide the points. The sides can be dragged all the same.
  if (b.x - a.x > 40) at.push([mx, a.y], [mx, b.y]);
  if (b.y - a.y > 40) at.push([a.x, my], [b.x, my]);
  for (const [x, y] of at) {
    ctx.fillStyle = OUTLINE; ctx.fillRect(x - 4, y - 4, 8, 8);
    ctx.fillStyle = SEL_BOX_COLOR; ctx.fillRect(x - 3, y - 3, 6, 6);
  }
}

interface Style {
  /** Colour of the box, and of the lines unless they show the sides. */
  color: string;
  sideLines: boolean;
  selected: boolean;
  alpha: number;
  /** The selected keypoint, or -1. */
  k: number;
  names: boolean;
  /** Also show absent points that have a place, so that they can be grabbed. */
  absent: boolean;
  handles: boolean;
}

const FONT = '11px "Geist Mono Variable", ui-monospace, Consolas, monospace';

/** Beside a point, on its right unless `left`. */
function writeName(ctx: Ctx, name: string, p: Pt, r: number, color: string, left = false) {
  const x = left ? p.x - r - 4 : p.x + r + 4;
  ctx.font = FONT;
  ctx.textBaseline = "middle";
  ctx.textAlign = left ? "right" : "left";
  ctx.lineWidth = 3; ctx.lineJoin = "round"; ctx.strokeStyle = OUTLINE;
  ctx.strokeText(name, x, p.y);
  ctx.fillStyle = color;
  ctx.fillText(name, x, p.y);
}

function drawPerson(ctx: Ctx, t: Transform, inst: EInstance, s: Style) {
  const r = dotRadius(inst.box, t.scale);
  const at = inst.kpts.map((k) => imageToScreen(t, k.x, k.y));
  ctx.globalAlpha = s.alpha;
  if (inst.box) drawBox(ctx, t, inst.box, s.selected ? SEL_BOX_COLOR : s.color, s.selected ? 2 : 1);

  const edges = SKELETON.filter(([a, b]) => inst.kpts[a].v > 0 && inst.kpts[b].v > 0);
  const width = Math.max(1.25, r * 0.5);
  for (const under of [true, false]) {
    ctx.lineWidth = under ? width + 2 : width;
    for (const [a, b] of edges) {
      ctx.strokeStyle = under ? OUTLINE : s.sideLines ? SIDE_COLORS[KPT_SIDE[b]] : s.color;
      ctx.beginPath(); ctx.moveTo(at[a].x, at[a].y); ctx.lineTo(at[b].x, at[b].y); ctx.stroke();
    }
  }

  inst.kpts.forEach((kp, k) => {
    if (kp.v === 0 && (!s.absent || isUnplaced(kp))) return;
    if (k === s.k) { ring(ctx, at[k], r + 4, 3.5, OUTLINE); ring(ctx, at[k], r + 4, 1.5, "rgb(255,255,255)"); }
    drawDot(ctx, at[k], k === s.k ? r + 1 : r, kp.v, SIDE_COLORS[KPT_SIDE[k]]);
  });
  if (s.handles && inst.box) drawHandles(ctx, t, inst.box);

  if (s.names) {
    inst.kpts.forEach((kp, k) => { if (kp.v > 0) writeName(ctx, KPT_NAMES[k], at[k], r, SIDE_COLORS[KPT_SIDE[k]]); });
  }
  ctx.globalAlpha = 1;
}

// ── What the model suggests ───────────────────────────────────────────────

/** Dashed, so that it can never be taken for a label. */
function dashed(ctx: Ctx, trace: () => void, color = PRED_COLOR) {
  ctx.setLineDash([5, 4]);
  for (const [c, w] of [[SHADE, 3], [color, 1.5]] as const) {
    ctx.strokeStyle = c; ctx.lineWidth = w;
    trace();
  }
  ctx.setLineDash([]);
}

function line(ctx: Ctx, a: Pt, b: Pt) {
  ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
}

/** Somebody only the model sees. */
function drawExtra(ctx: Ctx, t: Transform, inst: EInstance, alpha: number) {
  const r = dotRadius(inst.box, t.scale) * 0.8;
  const at = inst.kpts.map((k) => imageToScreen(t, k.x, k.y));
  ctx.globalAlpha = alpha;
  if (inst.box) {
    const a = imageToScreen(t, inst.box[0], inst.box[1]), b = imageToScreen(t, inst.box[2], inst.box[3]);
    dashed(ctx, () => ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y));
  }
  dashed(ctx, () => {
    for (const [a, b] of SKELETON) if (inst.kpts[a].v > 0 && inst.kpts[b].v > 0) line(ctx, at[a], at[b]);
  });
  inst.kpts.forEach((k, i) => { if (k.v > 0) { disc(ctx, at[i], r + 1, OUTLINE); disc(ctx, at[i], r, PRED_COLOR); } });
  ctx.globalAlpha = 1;
}

function diamond(ctx: Ctx, p: Pt, r: number) {
  for (const [color, width] of [[OUTLINE, 3.5], [PRED_COLOR, 1.5]] as const) {
    ctx.strokeStyle = color; ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(p.x, p.y - r); ctx.lineTo(p.x + r, p.y); ctx.lineTo(p.x, p.y + r); ctx.lineTo(p.x - r, p.y);
    ctx.closePath(); ctx.stroke();
  }
}

/** Where the model has the points it disagrees about, each tied to the labelled one. */
function drawPoints(ctx: Ctx, t: Transform, inst: EInstance, points: number[], pred: EInstance, alpha: number, names: boolean) {
  const r = dotRadius(inst.box, t.scale), size = r + 2;
  ctx.globalAlpha = alpha;
  for (const k of points) {
    const from = inst.kpts[k], b = imageToScreen(t, pred.kpts[k].x, pred.kpts[k].y);
    if (from.v === 0) {
      diamond(ctx, b, size);
      if (names) writeName(ctx, KPT_NAMES[k], b, size, PRED_COLOR);
      continue;
    }
    const a = imageToScreen(t, from.x, from.y), d = Math.hypot(b.x - a.x, b.y - a.y);
    const apart = d > r + 1 + size;
    if (apart) { // from the edge of the dot to the edge of the diamond
      const part = (s: number) => ({ x: a.x + (b.x - a.x) * s / d, y: a.y + (b.y - a.y) * s / d });
      dashed(ctx, () => line(ctx, part(r + 1), part(d - size)));
    }
    diamond(ctx, b, size);
    if (!apart) drawDot(ctx, a, r, from.v, SIDE_COLORS[KPT_SIDE[k]]); // never under its own diamond
  }
  ctx.globalAlpha = 1;
}

// ── The whole picture ─────────────────────────────────────────────────────

export interface Scene {
  people: EInstance[];
  /** Null: not shown. */
  suggestions?: Suggestions | null;
  /** The labelled person or the suggested one, and their point. */
  sel?: Sel | null;
  names?: boolean;
  /** With nobody selected: the ones it is about. The others are dimmed. */
  about?: ReadonlySet<number> | null;
  /** Absent points can be grabbed, so they are shown too. */
  editing?: boolean;
  /** The box of the selected person can be dragged right now. */
  handles?: boolean;
}

/** One set of labels, and on it only what the model would change. The selected
    person is drawn last, on top. */
export function drawScene(ctx: Ctx, t: Transform, {
  people, suggestions = null, sel = null, names = false, about = null, editing = false, handles = false,
}: Scene) {
  const extra = suggestions?.extra ?? [];
  const chosen = [...people, ...extra].find((i) => i.id === sel?.id) ?? null;
  const strength = (inst: EInstance) => (chosen ? inst === chosen : !about || about.has(inst.id)) ? 1 : DIM;

  for (const inst of extra) drawExtra(ctx, t, inst, inst === chosen ? 1 : PALE * strength(inst));
  const show = (inst: EInstance) => drawPerson(ctx, t, inst, {
    color: GT_COLOR, sideLines: true, selected: inst === chosen, alpha: strength(inst),
    k: inst === chosen && sel ? sel.k : -1, names: names && strength(inst) === 1,
    absent: editing, handles: handles && inst === chosen,
  });
  for (const inst of people) if (inst !== chosen) show(inst);
  if (chosen && people.includes(chosen)) show(chosen);
  for (const inst of people) {
    const v = suggestions?.verdicts.get(inst.id);
    if (v?.kind === "points") drawPoints(ctx, t, inst, v.points, v.pred, strength(inst), names);
  }
}

/** The model's own poses, in place of the labels. */
export function drawModel(ctx: Ctx, t: Transform, preds: EInstance[], names = false) {
  for (const inst of preds) {
    drawPerson(ctx, t, inst, {
      color: PRED_COLOR, sideLines: false, selected: false, alpha: 1, k: -1, names, absent: false, handles: false,
    });
  }
}

// ── Two answers side by side ──────────────────────────────────────────────

/** Somebody two answers do not agree about: their places in this answer and in
    the other one (null: not there), and the points that differ. */
export interface Apart { own: number | null; other: number | null; points: number[]; }

/** Everything that differs is white: solid where this answer has it, dashed where the other one does. */
const APART = "rgb(255,255,255)";

/** One of two answers. `at`: the difference to look at; null for all of them. */
export function drawAnswer(ctx: Ctx, t: Transform, people: EInstance[], others: EInstance[], apart: Apart[], at: number | null) {
  const shown = at === null ? apart : apart.slice(at, at + 1);
  const own = shown.flatMap((d) => d.own ?? []);
  drawScene(ctx, t, { people, about: apart.length ? new Set(own) : null, sel: at !== null && own.length ? { id: own[0], k: -1 } : null });
  for (const d of shown) {
    const here = people[d.own ?? -1], there = others[d.other ?? -1];
    // Among several people, rings on a whole pose would only hide it.
    const whole = !there || (shown.length > 1 && d.points.length > FEW);
    if (here && there && !whole) drawApart(ctx, t, here, there, d.points, shown.length === 1);
    else if (here?.box) drawBox(ctx, t, here.box, APART, 2);
    else if (there?.box) {
      const a = imageToScreen(t, there.box[0], there.box[1]), b = imageToScreen(t, there.box[2], there.box[3]);
      dashed(ctx, () => ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y), APART);
    }
  }
}

function drawApart(ctx: Ctx, t: Transform, here: EInstance, there: EInstance, points: number[], names: boolean) {
  const r = dotRadius(here.box, t.scale) * 1.4 + 2, few = points.length <= FEW;
  for (const k of points) {
    const mine = here.kpts[k], theirs = there.kpts[k];
    const a = imageToScreen(t, mine.x, mine.y), b = imageToScreen(t, theirs.x, theirs.y);
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    // Of a whole pose the way of every point would only be a tangle.
    if (theirs.v > 0 && (few || mine.v === 0)) {
      dashed(ctx, () => { ctx.beginPath(); ctx.arc(b.x, b.y, r, 0, Math.PI * 2); ctx.stroke(); }, APART);
      if (mine.v > 0 && d > 2 * r) {
        const part = (s: number) => ({ x: a.x + (b.x - a.x) * s / d, y: a.y + (b.y - a.y) * s / d });
        dashed(ctx, () => line(ctx, part(r), part(d - r)), APART);
      }
    }
    if (mine.v > 0) { ring(ctx, a, r, 4, OUTLINE); ring(ctx, a, r, 2, APART); }
    // Away from the line to the other place.
    if (names && few) writeName(ctx, KPT_FULL_NAMES[k], mine.v > 0 ? a : b, r, APART, mine.v > 0 && theirs.v > 0 && b.x > a.x);
  }
}
