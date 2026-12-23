import { describe, it, expect } from "vitest";
import { ABSENT_COLOR, GT_COLOR, PRED_COLOR, SIDE_COLORS } from "./constants";
import type { EInstance } from "./editor";
import { denormGT, dotRadius, drawEditor, drawOverlay, SEL_BOX_COLOR, type Scene } from "./render";

/** Records what was painted, in which colour and at which strength. */
function recorder() {
  const ops: { op: string; color: string; alpha: number; args: unknown[] }[] = [];
  const ctx = {
    fillStyle: "", strokeStyle: "", lineWidth: 0, globalAlpha: 1, font: "", textBaseline: "",
    beginPath() {}, moveTo() {}, lineTo() { path = "line"; }, arc() { path = "arc"; },
    fill() { ops.push({ op: "fill:" + path, color: ctx.fillStyle, alpha: ctx.globalAlpha, args: [] }); },
    stroke() { ops.push({ op: "stroke:" + path, color: ctx.strokeStyle, alpha: ctx.globalAlpha, args: [] }); },
    strokeRect(...args: unknown[]) { ops.push({ op: "box", color: ctx.strokeStyle, alpha: ctx.globalAlpha, args }); },
    fillRect(...args: unknown[]) { ops.push({ op: "square", color: ctx.fillStyle, alpha: ctx.globalAlpha, args }); },
    strokeText() {},
    fillText(...args: unknown[]) { ops.push({ op: "text", color: ctx.fillStyle, alpha: ctx.globalAlpha, args }); },
  };
  let path = "";
  const count = (op: string, color?: string) => ops.filter((o) => o.op === op && (!color || o.color === color)).length;
  return { ctx: ctx as unknown as CanvasRenderingContext2D, ops, count };
}

const T = { scale: 1, tx: 0, ty: 0 };
function person(id = 0, v = 2, x = 100): EInstance {
  return {
    id, box: [x - 50, 50, x + 50, 250],
    kpts: Array.from({ length: 15 }, (_, i) => ({ x, y: 60 + 10 * i, v })),
  };
}
const scene = (gt: EInstance[], pred: EInstance[] = []): Scene => ({ gt, pred, imgW: 640, imgH: 640 });

describe("render", () => {
  it("denormGT scales kpts and box to pixels and keeps the row", () => {
    const kpts = Array.from({ length: 15 }, () => [0.5, 0.5, 2] as [number, number, number]);
    const [p] = denormGT([{ cx: 0.5, cy: 0.5, w: 0.1, h: 0.4, kpts, src: 3 }], 640, 640);
    expect(p.kpts[0]).toEqual({ x: 320, y: 320, v: 2 });
    expect(p.box).toEqual([288, 192, 352, 448]);
    expect([p.id, p.src]).toEqual([0, 3]);
  });

  it("each view shows its own part", () => {
    const boxes = (view: 0 | 1 | 2 | 3) => {
      const r = recorder();
      drawOverlay(r.ctx, T, scene([person()], [person()]), view);
      return [r.count("box", GT_COLOR), r.count("box", PRED_COLOR), r.ops.length > 0];
    };
    expect(boxes(0)).toEqual([1, 0, true]);
    expect(boxes(1)).toEqual([0, 1, true]);
    expect(boxes(2)).toEqual([1, 1, true]);
    expect(boxes(3)).toEqual([0, 0, false]);
  });

  it("colours the limbs by side, and a prediction's lines in one colour", () => {
    const r = recorder();
    drawOverlay(r.ctx, T, scene([person()]), 0);
    expect(r.count("stroke:line", SIDE_COLORS.left)).toBe(6);
    expect(r.count("stroke:line", SIDE_COLORS.right)).toBe(6);
    expect(r.count("stroke:line", SIDE_COLORS.mid)).toBe(2);
    const p = recorder();
    drawOverlay(p.ctx, T, scene([], [person()]), 1);
    expect(p.count("stroke:line", PRED_COLOR)).toBe(14);
  });

  it("fills visible points and rings occluded ones", () => {
    const seen = recorder(), hidden = recorder();
    drawOverlay(seen.ctx, T, scene([person(0, 2)]), 0);
    drawOverlay(hidden.ctx, T, scene([person(0, 1)]), 0);
    expect([seen.count("fill:arc", SIDE_COLORS.left), seen.count("stroke:arc", SIDE_COLORS.left)]).toEqual([6, 0]);
    expect([hidden.count("fill:arc", SIDE_COLORS.left), hidden.count("stroke:arc", SIDE_COLORS.left)]).toEqual([0, 6]);
  });

  it("shows absent points in the editor only, and never those without a place", () => {
    const p = person(0, 0);
    p.kpts[4] = { x: 0, y: 0, v: 0 };
    const review = recorder(), editor = recorder();
    drawOverlay(review.ctx, T, scene([p]), 0);
    drawEditor(editor.ctx, T, [p], [], null);
    expect(review.count("fill:arc")).toBe(0);
    expect(editor.count("fill:arc", ABSENT_COLOR)).toBe(14);
  });

  it("dims the others and marks the selected person", () => {
    const r = recorder();
    drawEditor(r.ctx, T, [person(0), person(1, 2, 400)], [person(0), person(1, 2, 400)], { id: 1, k: -1 });
    expect(r.ops.filter((o) => o.op === "box" && o.color === SEL_BOX_COLOR)).toMatchObject([{ alpha: 1, args: [350, 50, 100, 200] }]);
    expect(r.ops.filter((o) => o.op === "box" && o.color === GT_COLOR)).toMatchObject([{ alpha: 0.4 }]);
    // Of the predictions, the one on the selected person stays at full strength.
    expect(r.ops.filter((o) => o.op === "box" && o.color === PRED_COLOR).map((o) => o.alpha)).toEqual([0.4, 1]);
    expect(r.count("square", SEL_BOX_COLOR)).toBe(8);
  });

  it("offers no box handles in review", () => {
    const r = recorder();
    drawOverlay(r.ctx, T, scene([person()]), 0, { id: 0, k: -1 });
    expect(r.count("box", SEL_BOX_COLOR)).toBe(1);
    expect(r.count("square")).toBe(0);
  });

  it("writes names only when asked", () => {
    const off = recorder(), on = recorder();
    drawOverlay(off.ctx, T, scene([person()]), 0);
    drawOverlay(on.ctx, T, scene([person()]), 0, null, true);
    expect([off.count("text"), on.count("text")]).toEqual([0, 15]);
  });

  it("dots shrink with the person", () => {
    expect(dotRadius([0, 0, 50, 100], 1)).toBe(2);
    expect(dotRadius([0, 0, 50, 180], 1)).toBe(3);
    expect(dotRadius([0, 0, 50, 180], 10)).toBe(4.5);
  });
});
