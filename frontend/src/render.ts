import { ABSENT_COLOR, GT_COLOR, KPT_NAMES, KPT_SIDE, PRED_COLOR, SIDE_COLORS, SKELETON } from "./constants";
import type { Box, EInstance } from "./editor";
import { iou, isUnplaced, type Sel } from "./hits";
import { imageToScreen, type Transform } from "./transform";
import type { Instance, View } from "./types";

export interface Scene { gt: EInstance[]; pred: EInstance[]; imgW: number; imgH: number; }

export const SEL_BOX_COLOR = "rgb(45,212,191)";
const OUTLINE = "rgba(0,0,0,0.75)";
/** Strength of everybody else while one person is selected. */
const DIM = 0.4;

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

/** Small people get small dots, or the dots would cover the pose. */
export function dotRadius(box: Box | null, scale: number): number {
  if (!box) return 4;
  const size = Math.max(box[2] - box[0], box[3] - box[1]) * scale;
  return Math.min(4.5, Math.max(2, size / 60));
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
    ctx.font = '11px "Geist Mono Variable", ui-monospace, Consolas, monospace';
    ctx.textBaseline = "middle";
    ctx.lineWidth = 3; ctx.strokeStyle = OUTLINE;
    inst.kpts.forEach((kp, k) => {
      if (kp.v === 0) return;
      ctx.strokeText(KPT_NAMES[k], at[k].x + r + 4, at[k].y);
      ctx.fillStyle = SIDE_COLORS[KPT_SIDE[k]];
      ctx.fillText(KPT_NAMES[k], at[k].x + r + 4, at[k].y);
    });
  }
  ctx.globalAlpha = 1;
}

/** Predictions first, then the labels, the selected person last, on top. */
function drawPeople(ctx: Ctx, t: Transform, gt: EInstance[], pred: EInstance[], sel: Sel | null,
                    names: boolean, editing: boolean, handles = editing) {
  const chosen = gt.find((i) => i.id === sel?.id) ?? null;
  const show = (inst: EInstance, isGt: boolean) => {
    const selected = inst === chosen;
    const strong = !chosen || selected || (!isGt && iou(chosen.box, inst.box) > 0.3);
    drawPerson(ctx, t, inst, {
      color: isGt ? GT_COLOR : PRED_COLOR, sideLines: isGt, selected,
      alpha: strong ? 1 : DIM, k: selected && sel ? sel.k : -1,
      // Two sets of names on nearly the same points would be unreadable.
      names: names && strong && (isGt || gt.length === 0), absent: editing && isGt, handles: handles && selected,
    });
  };
  for (const i of pred) show(i, false);
  for (const i of gt) if (i !== chosen) show(i, true);
  if (chosen) show(chosen, true);
}

/** `handles`: the box of the selected person can be dragged right now. */
export function drawEditor(ctx: Ctx, t: Transform, gt: EInstance[], pred: EInstance[],
                           sel: Sel | null, names = false, handles = true) {
  drawPeople(ctx, t, gt, pred, sel, names, true, handles);
}

export const VIEWS = ["GT", "PRED", "Both", "Image"];

/** What a view shows; the last one is the bare picture. */
export function inView(scene: Scene, view: View): { gt: EInstance[]; pred: EInstance[] } {
  return {
    gt: view === 0 || view === 2 ? scene.gt : [],
    pred: view === 1 || view === 2 ? scene.pred : [],
  };
}

export function drawOverlay(ctx: Ctx, t: Transform, scene: Scene, view: View, sel: Sel | null = null, names = false) {
  const { gt, pred } = inView(scene, view);
  drawPeople(ctx, t, gt, pred, sel, names, false);
}
