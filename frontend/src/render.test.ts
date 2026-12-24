import { describe, it, expect } from "vitest";
import { ABSENT_COLOR, GT_COLOR, PRED_COLOR, SIDE_COLORS } from "./constants";
import type { EInstance } from "./editor";
import type { PredInstance } from "./prediction";
import { denormGT, drawAnswer, drawModel, drawScene, SEL_BOX_COLOR, type Apart, type Scene } from "./render";
import { compare } from "./suggest";

/** Records what was painted, in which colour and at which strength. */
function recorder() {
  const ops: { op: string; color: string; alpha: number; args: unknown[]; dashed: boolean }[] = [];
  const add = (op: string, color: string, ...args: unknown[]) => ops.push({ op, color, alpha: ctx.globalAlpha, args, dashed });
  const ctx = {
    fillStyle: "", strokeStyle: "", lineWidth: 0, globalAlpha: 1, font: "", textBaseline: "",
    setLineDash(d: number[]) { dashed = d.length > 0; },
    beginPath() {}, moveTo() {}, lineTo() { path = "line"; }, arc() { path = "arc"; }, closePath() { path = "shape"; },
    fill() { add("fill:" + path, ctx.fillStyle); },
    stroke() { add("stroke:" + path, ctx.strokeStyle); },
    strokeRect(...args: unknown[]) { add("box", ctx.strokeStyle, ...args); },
    fillRect(...args: unknown[]) { add("square", ctx.fillStyle, ...args); },
    strokeText() {},
    fillText(...args: unknown[]) { add("text", ctx.fillStyle, ...args); },
  };
  let path = "", dashed = false;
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
/** The model's version, with some points moved to the right. */
function seen(id: number, like: EInstance, moved: number[] = [], dx = 40): PredInstance {
  return { id, conf: 0.9, box: like.box!, kpts: like.kpts.map((k, i) => ({ ...k, v: 2, x: k.x + (moved.includes(i) ? dx : 0) })) };
}
function paint(scene: Scene) {
  const r = recorder();
  drawScene(r.ctx, T, scene);
  return r;
}

describe("render", () => {
  it("denormGT scales kpts and box to pixels and keeps the row", () => {
    const kpts = Array.from({ length: 15 }, () => [0.5, 0.5, 2] as [number, number, number]);
    const [p] = denormGT([{ cx: 0.5, cy: 0.5, w: 0.1, h: 0.4, kpts, src: 3 }], 640, 640);
    expect(p.kpts[0]).toEqual({ x: 320, y: 320, v: 2 });
    expect(p.box).toEqual([288, 192, 352, 448]);
    expect([p.id, p.src]).toEqual([0, 3]);
  });

  it("colours the limbs of a label by side, and the model's own poses in one colour", () => {
    const r = paint({ people: [person()] });
    expect(r.count("stroke:line", SIDE_COLORS.left)).toBe(6);
    expect(r.count("stroke:line", SIDE_COLORS.right)).toBe(6);
    expect(r.count("stroke:line", SIDE_COLORS.mid)).toBe(2);
    const p = recorder();
    drawModel(p.ctx, T, [person()]);
    expect(p.count("stroke:line", PRED_COLOR)).toBe(14);
    expect(p.count("box", GT_COLOR)).toBe(0);
  });

  it("fills visible points and rings occluded ones", () => {
    const visible = paint({ people: [person(0, 2)] }), hidden = paint({ people: [person(0, 1)] });
    expect([visible.count("fill:arc", SIDE_COLORS.left), visible.count("stroke:arc", SIDE_COLORS.left)]).toEqual([6, 0]);
    expect([hidden.count("fill:arc", SIDE_COLORS.left), hidden.count("stroke:arc", SIDE_COLORS.left)]).toEqual([0, 6]);
  });

  it("shows absent points in the editor only, and never those without a place", () => {
    const p = person(0, 0);
    p.kpts[4] = { x: 0, y: 0, v: 0 };
    expect(paint({ people: [p] }).count("fill:arc")).toBe(0);
    expect(paint({ people: [p], editing: true }).count("fill:arc", ABSENT_COLOR)).toBe(14);
  });

  it("dims the others and marks the selected person", () => {
    const r = paint({ people: [person(0), person(1, 2, 400)], sel: { id: 1, k: -1 }, handles: true });
    expect(r.ops.filter((o) => o.op === "box" && o.color === SEL_BOX_COLOR)).toMatchObject([{ alpha: 1, args: [350, 50, 100, 200] }]);
    expect(r.ops.filter((o) => o.op === "box" && o.color === GT_COLOR)).toMatchObject([{ alpha: 0.4 }]);
    expect(r.count("square", SEL_BOX_COLOR)).toBe(8);
  });

  it("offers no box handles in review", () => {
    const r = paint({ people: [person()], sel: { id: 0, k: -1 } });
    expect(r.count("box", SEL_BOX_COLOR)).toBe(1);
    expect(r.count("square")).toBe(0);
  });

  it("writes names only when asked", () => {
    expect(paint({ people: [person()] }).count("text")).toBe(0);
    expect(paint({ people: [person()], names: true }).count("text")).toBe(15);
  });
});

describe("render: suggestions", () => {
  const A = person(0), B = person(1, 2, 400);
  const pink = (r: ReturnType<typeof recorder>) => r.ops.filter((o) => o.color === PRED_COLOR);

  it("paints nothing for people the model agrees about, sees in another pose, or does not see", () => {
    const people = [A, B, person(2, 2, 550)];
    const preds = [seen(-1, A), seen(-2, B, A.kpts.map((_, i) => i))];
    expect(pink(paint({ people, suggestions: compare(people, preds, people) }))).toEqual([]);
  });

  it("ties a point that differs to its label with dashes, and marks it with a diamond", () => {
    const r = paint({ people: [A], suggestions: compare([A], [seen(-1, A, [3, 7])], [A]) });
    expect(pink(r).map((o) => [o.op, o.dashed])).toEqual([
      ["stroke:line", true], ["stroke:shape", false], ["stroke:line", true], ["stroke:shape", false],
    ]);
  });

  it("marks an absent point with the diamond alone, and says which it is when names are on", () => {
    const p = { ...A, kpts: A.kpts.map((k, i) => i === 3 ? { x: 0, y: 0, v: 0 } : k) };
    const r = paint({ people: [p], suggestions: compare([p], [seen(-1, A)], [p]), names: true });
    expect(pink(r).map((o) => o.op)).toEqual(["stroke:shape", "text"]);
  });

  it("paints the labelled dot over a diamond that would cover it", () => {
    const small: EInstance = { id: 0, box: [100, 100, 120, 130], kpts: A.kpts.map((_, i) => ({ x: 110, y: 101 + 2 * i, v: 2 })) };
    const { ops } = paint({ people: [small], suggestions: compare([small], [seen(-1, small, [3], 5)], [small]) });
    expect(ops[ops.length - 1]).toMatchObject({ op: "fill:arc", color: SIDE_COLORS.left });
  });

  it("draws extra people pale and dashed, and dims everything about the others", () => {
    const preds = [seen(-1, A, [3]), seen(-2, B)];
    const suggestions = compare([A], preds, [A]);
    const lines = pink(paint({ people: [A], suggestions })).filter((o) => o.op !== "fill:arc" && o.op !== "stroke:shape");
    expect(lines.every((o) => o.dashed)).toBe(true);
    const alphas = (id: number) => {
      const p = pink(paint({ people: [A], suggestions, sel: { id, k: -1 } }));
      return { extra: p.find((o) => o.op === "box")!.alpha, point: p.find((o) => o.op === "stroke:shape")!.alpha };
    };
    expect(alphas(0).extra).toBeLessThan(0.4);
    expect(alphas(0).point).toBe(1);
    expect(alphas(-2)).toEqual({ extra: 1, point: 0.4 });
  });
});

describe("render: two answers", () => {
  const WHITE = "rgb(255,255,255)";
  const A = person(0), B = person(1, 2, 400);
  const moved = (p: EInstance, ks: number[], v = 2) => ({ ...p, kpts: p.kpts.map((q, k) => ks.includes(k) ? { x: q.x + 60, y: q.y, v } : q) });
  function answer(people: EInstance[], others: EInstance[], apart: Apart[], at: number | null = null) {
    const r = recorder();
    drawAnswer(r.ctx, T, people, others, apart, at);
    return { ...r, white: r.ops.filter((o) => o.color === WHITE).map((o) => `${o.op}${o.dashed ? " dashed" : ""}`) };
  }

  it("rings a point that is elsewhere, and shows by dashes where the other answer has it", () => {
    const r = answer([A], [moved(A, [7])], [{ own: 0, other: 0, points: [7] }], 0);
    expect(r.white).toEqual(["stroke:arc dashed", "stroke:line dashed", "stroke:arc", "text"]);
    expect(r.ops.filter((o) => o.op === "text")).toMatchObject([{ args: ["Left wrist", expect.any(Number), 130] }]);
    expect(r.count("box", SEL_BOX_COLOR)).toBe(1);
  });

  it("shows a point that only one of them has in both", () => {
    const apart = [{ own: 0, other: 0, points: [9] }], without = moved(A, [9], 0);
    expect(answer([A], [without], apart, 0).white).toEqual(["stroke:arc", "text"]);
    expect(answer([without], [A], apart, 0).white).toEqual(["stroke:arc dashed", "text"]);
  });

  it("shows a person that only one of them has in both", () => {
    expect(answer([A, B], [A], [{ own: 1, other: null, points: [] }]).white).toEqual(["box"]);
    expect(answer([A], [A, B], [{ own: null, other: 1, points: [] }]).white).toEqual(["box dashed"]);
  });

  it("dims whoever it is not about", () => {
    const boxes = (at: number | null) => answer([A, B, person(2, 2, 700)], [A, B], [
      { own: 1, other: 1, points: [3] }, { own: 2, other: null, points: [] }], at).ops
      .filter((o) => o.op === "box" && (o.color === GT_COLOR || o.color === SEL_BOX_COLOR)).map((o) => o.alpha);
    expect(boxes(null)).toEqual([0.4, 1, 1]);
    expect(boxes(0).sort()).toEqual([0.4, 0.4, 1]);
    expect(answer([A], [A], []).ops.every((o) => o.alpha === 1)).toBe(true);
  });

  it("rings every point of another pose, without lines or names, but only when it is the one to look at", () => {
    const all = [1, 2, 3, 4, 5, 6], apart = [{ own: 0, other: 0, points: all }, { own: 1, other: null, points: [] }];
    expect(answer([A, B], [moved(A, all)], apart, 0).white).toEqual(all.map(() => "stroke:arc"));
    expect(answer([A, B], [moved(A, all)], apart).white).toEqual(["box", "box"]);
  });
});
