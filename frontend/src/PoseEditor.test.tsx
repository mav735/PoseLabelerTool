import { afterAll, beforeAll, beforeEach, describe, it, expect, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { PoseEditor } from "./PoseEditor";
import type { Box, EInstance } from "./editor";
import * as api from "./api";
import type { Prediction, PredInstance } from "./prediction";

// jsdom has no pointer events here, and no layout: a 640 x 640 canvas shows the
// 640 x 640 image at 1:1.
const size = { configurable: true, get: () => 640 };
beforeAll(() => {
  Object.assign(document.defaultView!, { PointerEvent: MouseEvent });
  Object.defineProperty(HTMLCanvasElement.prototype, "clientWidth", size);
  Object.defineProperty(HTMLCanvasElement.prototype, "clientHeight", size);
});
afterAll(() => {
  delete (HTMLCanvasElement.prototype as { clientWidth?: number }).clientWidth;
  delete (HTMLCanvasElement.prototype as { clientHeight?: number }).clientHeight;
});

beforeEach(() => { vi.spyOn(api, "listModels").mockReturnValue(new Promise(() => {})); });

/** Head at the top left of the box, chest at the bottom right, the rest without a place. */
function person(id: number, [x1, y1, x2, y2]: Box, src: number | undefined = id): EInstance {
  const kpts = Array.from({ length: 15 }, () => ({ x: 0, y: 0, v: 0 }));
  kpts[0] = { x: x1, y: y1, v: 2 };
  kpts[1] = { x: x2, y: y2, v: 2 };
  return { id, src, kpts, box: [x1, y1, x2, y2] };
}
const A = () => person(0, [100, 100, 200, 300]);
const B = () => person(1, [400, 100, 500, 300]);
const ready = (...people: PredInstance[]): Prediction => ({ status: "ready", people, error: "" });
/** What the model sees of somebody, with some points elsewhere. */
function seen(id: number, like: EInstance, points: Record<number, [number, number]> = {}): PredInstance {
  const kpts = like.kpts.map((k, i) => points[i] ? { x: points[i][0], y: points[i][1], v: 2 } : k);
  return { id, conf: 0.9, box: like.box!, kpts };
}

function open(props: Partial<Parameters<typeof PoseEditor>[0]> = {}) {
  const onSave = vi.fn<(p: EInstance[]) => void>(), onCancel = vi.fn();
  const ui = (more = {}) => (
    <PoseEditor stem="100" imgW={640} imgH={640} img={null} gt0={[A(), B()]} pred={ready()}
                onRetryPred={() => {}} model="a.pt" onModel={() => {}} onSave={onSave} onCancel={onCancel} {...props} {...more} />
  );
  const r = render(ui());
  const canvas = document.querySelector("canvas")!;
  const at = (x: number, y: number, more = {}) => ({ clientX: x, clientY: y, button: 0, pointerId: 1, ...more });
  return {
    onSave, onCancel, canvas,
    update: (more: object) => r.rerender(ui(more)),
    down: (x: number, y: number, more = {}) => fireEvent.pointerDown(canvas, at(x, y, more)),
    move: (x: number, y: number) => fireEvent.pointerMove(canvas, at(x, y)),
    up: (x: number, y: number) => fireEvent.pointerUp(canvas, at(x, y)),
    click(x: number, y: number, more = {}) { this.down(x, y, more); this.up(x, y); },
    drag(from: [number, number], to: [number, number], more = {}) {
      this.down(...from, more);
      this.move((from[0] + to[0]) / 2, (from[1] + to[1]) / 2);
      this.move(...to);
      this.up(...to);
    },
    saved() {
      press("Enter");
      return onSave.mock.calls[onSave.mock.calls.length - 1][0];
    },
  };
}

function press(key: string, more = {}) {
  const code = /^[a-z]$/.test(key) ? "Key" + key.toUpperCase() : /^\d$/.test(key) ? "Digit" + key : key;
  fireEvent.keyDown(document.body, { key, code, ...more });
}

describe("PoseEditor: leaving", () => {
  it("Enter saves everybody", () => {
    expect(open().saved()).toEqual([A(), B()]);
  });

  it("Esc leaves at once when nothing changed", () => {
    const { onCancel } = open();
    press("n"); press("Escape"); // started a person, placed nothing
    press("Escape");
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("Esc asks once before it throws changes away", () => {
    const e = open();
    e.drag([100, 100], [120, 110]);
    press("Escape");
    expect(e.onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(/discard your changes/i);
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByRole("alert")).toBeNull();
    press("Escape"); press("Escape");
    expect(e.onCancel).toHaveBeenCalledTimes(1);
  });

  it("the Esc that ends adding never closes the editor", () => {
    const e = open();
    press("n");
    for (let i = 0; i < 15; i++) e.click(300 + i, 300 + 5 * i);
    press("Escape");
    expect(e.onCancel).not.toHaveBeenCalled();
  });

  it("warns before the page is closed, only while there are changes", () => {
    const e = open();
    const closing = () => !fireEvent(window, new Event("beforeunload", { cancelable: true }));
    expect(closing()).toBe(false);
    e.drag([100, 100], [120, 110]);
    expect(closing()).toBe(true);
    press("z", { ctrlKey: true });
    expect(closing()).toBe(false);
  });

  it("is frozen while a save runs", () => {
    const e = open();
    e.update({ frozen: true, saving: true });
    e.drag([100, 100], [150, 150]);
    press("x"); press("Enter"); press("Escape");
    expect(e.onSave).not.toHaveBeenCalled();
    expect(e.onCancel).not.toHaveBeenCalled();
    expect(document.querySelector(".actionbar")).toHaveAttribute("inert");
    e.update({ frozen: false });
    expect(e.saved()).toEqual([A(), B()]);
  });
});

describe("PoseEditor: the pointer", () => {
  it("drags a point by where it was grabbed", () => {
    const e = open();
    e.drag([106, 97], [126, 117]);
    expect(e.saved()[0].kpts[0]).toEqual({ x: 120, y: 120, v: 2 });
  });

  it("does not move a point on a click", () => {
    const e = open();
    e.down(106, 97); e.move(107, 98); e.up(107, 98);
    expect(e.saved()[0]).toEqual(A());
  });

  it("clamps to the image", () => {
    const e = open();
    e.drag([100, 100], [-300, 900]);
    expect(e.saved()[0].kpts[0]).toEqual({ x: 0, y: 640, v: 2 });
  });

  it("a drag inside a box pans; with Shift it moves the person", () => {
    const e = open();
    e.drag([150, 200], [170, 230]);
    expect(e.saved()[0]).toEqual(A());
    e.drag([150, 200], [170, 230], { shiftKey: true });
    expect(e.saved()[0].kpts[0]).toEqual({ x: 120, y: 130, v: 2 });
    expect(e.saved()[0].box).toEqual([120, 130, 220, 330]);
  });

  it("drags the box sides of the selected person", () => {
    const e = open();
    e.click(150, 200);
    e.drag([200, 200], [230, 200]);
    expect(e.saved()[0].box).toEqual([100, 100, 230, 300]);
    press("b");
    expect(e.saved()[0].box).toEqual([98, 96, 202, 304]);
  });

  it("right click only changes the visibility", () => {
    const e = open();
    e.down(104, 100, { button: 2 }); e.move(115, 110); e.up(115, 110);
    fireEvent.contextMenu(e.canvas, { clientX: 104, clientY: 100, button: 2 });
    expect(e.saved()[0]).toEqual({ ...A(), kpts: [{ x: 100, y: 100, v: 1 }, ...A().kpts.slice(1)] });
  });

  it("cannot grab points without a place, nor hidden people", () => {
    const e = open();
    e.drag([2, 2], [50, 50]);
    fireEvent.click(screen.getAllByRole("button", { name: "hide" })[0]); // Player 1
    e.drag([100, 100], [150, 150]);
    fireEvent.click(screen.getByRole("button", { name: /All labels — hide/ }));
    e.drag([400, 100], [450, 150]);
    fireEvent.contextMenu(e.canvas, { clientX: 400, clientY: 100, button: 2 });
    expect(e.saved()).toEqual([A(), B()]);
  });

  it("names the point under the cursor", () => {
    const e = open();
    e.move(101, 101);
    expect(document.querySelector(".popup")).toHaveTextContent("Head: visible");
    e.move(300, 500);
    expect(document.querySelector(".popup")).toBeNull();
  });
});

describe("PoseEditor: undo", () => {
  it("takes back a whole drag, and brings it back", () => {
    const e = open();
    e.drag([100, 100], [140, 140]);
    const moved = e.saved()[0];
    press("z", { ctrlKey: true });
    expect(e.saved()[0]).toEqual(A());
    press("z", { ctrlKey: true, shiftKey: true });
    expect(e.saved()[0]).toEqual(moved);
    press("z", { ctrlKey: true }); press("y", { ctrlKey: true });
    expect(e.saved()[0]).toEqual(moved);
  });

  it("restores a deleted person", () => {
    const e = open();
    e.click(150, 200); press("x");
    expect(e.saved()).toEqual([B()]);
    press("z", { ctrlKey: true });
    expect(e.saved()).toEqual([A(), B()]);
  });

  it("undo during a drag ends the drag", () => {
    const e = open();
    e.down(100, 100); e.move(140, 140);
    press("z", { ctrlKey: true });
    e.move(180, 180); e.up(180, 180);
    expect(e.saved()).toEqual([A(), B()]);
  });

  it("deleting during a drag does not move anybody else", () => {
    const e = open();
    e.down(100, 100); e.move(110, 110);
    press("x");
    e.move(300, 300); e.up(300, 300);
    expect(e.saved()).toEqual([B()]);
  });
});

describe("PoseEditor: adding", () => {
  it("says the full name and the side, and places only with the left button", () => {
    const e = open({ gt0: [] });
    press("n");
    expect(document.querySelector(".addhud")).toHaveTextContent("Place: Head 1/15");
    e.click(300, 100, { button: 2 }); e.click(300, 100, { button: 1 });
    expect(document.querySelector(".addhud")).toHaveTextContent("Place: Head 1/15");
    e.click(300, 100); press("s"); press("s");
    expect(document.querySelector(".addhud")).toHaveTextContent("Place: Left hip, the person's own left 4/15");
    press("Backspace");
    expect(document.querySelector(".addhud")).toHaveTextContent("Place: Pelvis 3/15");
    const [p] = e.saved();
    expect(p.src).toBeUndefined();
    expect(p.kpts[0]).toEqual({ x: 300, y: 100, v: 2 });
  });

  it("goes on with its own person after a second n and a selection", () => {
    const e = open();
    press("n"); e.click(300, 100);
    press("n");
    fireEvent.click(screen.getByRole("button", { name: /Player 1/ }));
    e.click(300, 150);
    const saved = e.saved();
    expect(saved).toHaveLength(3);
    expect(saved.slice(0, 2)).toEqual([A(), B()]);
    expect(saved[2].kpts[1]).toEqual({ x: 300, y: 150, v: 2 });
  });

  it("x while adding removes the new person and ends adding", () => {
    const e = open();
    e.click(150, 200); press("n"); e.click(300, 100); press("x");
    expect(document.querySelector(".addhud")).toBeNull();
    e.click(300, 200);
    expect(e.saved()).toEqual([A(), B()]);
  });
});

describe("PoseEditor: keys on a point", () => {
  it("nudges by 1 and by 5, held keys included, as one step", () => {
    const e = open();
    e.click(100, 100);
    press("ArrowRight"); press("ArrowRight", { repeat: true }); press("ArrowDown", { shiftKey: true });
    expect(e.saved()[0].kpts[0]).toEqual({ x: 102, y: 105, v: 2 });
    press("z", { ctrlKey: true });
    expect(e.saved()[0]).toEqual(A());
  });

  it("sets the visibility directly and steps through the points", () => {
    const e = open();
    e.click(100, 100);
    press("2");
    press("]", { code: "BracketRight" });
    expect(document.querySelector(".addhud")).toHaveTextContent("Player 1: Chest, visible");
    press("3");
    press("[", { code: "BracketLeft" });
    expect(document.querySelector(".addhud")).toHaveTextContent("Player 1: Head, occluded");
    expect(e.saved()[0].kpts.slice(0, 2).map((k) => k.v)).toEqual([1, 0]);
  });

  it("does not nudge a point that has no place", () => {
    const e = open();
    e.click(150, 200);
    for (let i = 0; i < 3; i++) press("]", { code: "BracketRight" }); // pelvis
    press("ArrowRight");
    expect(screen.getByText(/no place yet/)).toBeInTheDocument();
    expect(e.saved()).toEqual([A(), B()]);
  });

  it("Tab steps through people and f swaps the sides", () => {
    const e = open();
    press("Tab"); press("Tab");
    expect(screen.getByRole("button", { name: /Player 2/ })).toHaveAttribute("aria-pressed", "true");
    press("Tab", { shiftKey: true });
    expect(screen.getByRole("button", { name: /Player 1/ })).toHaveAttribute("aria-pressed", "true");
    press("1"); // no point selected
    expect(screen.getByText(/select a point first/i)).toBeInTheDocument();
    press("f");
    expect(e.saved()[0]).not.toBe(A());
  });
});

describe("PoseEditor: suggestions", () => {
  /** The model has A's head elsewhere, B as labelled, and one person more. */
  const three = () => ready(seen(-1, A(), { 0: [150, 120] }), seen(-2, B()), seen(-3, person(9, [20, 400, 120, 500])));
  const cards = () => [...document.querySelectorAll(".inst-label")].map((n) => n.textContent);

  it("p takes the selected person's, then goes on to whoever has one, then says that is all", () => {
    const e = open({ pred: three() });
    press("p");
    expect(screen.getByText("Player 1: head taken")).toBeInTheDocument();
    expect(e.saved()[0]).toMatchObject({ id: 0, src: 0, kpts: [{ x: 150, y: 120, v: 2 }, ...A().kpts.slice(1)] });
    press("p");
    expect(e.saved()).toHaveLength(3);
    expect(e.saved()[2].src).toBeUndefined();
    press("p");
    expect(screen.getByText("The model has nothing more to suggest.")).toBeInTheDocument();
    press("z", { ctrlKey: true }); press("z", { ctrlKey: true });
    expect(e.saved()).toEqual([A(), B()]);
  });

  it("Shift+P takes everything as one step", () => {
    const e = open({ pred: three() });
    press("p", { shiftKey: true });
    expect(e.saved()).toHaveLength(3);
    expect(cards()).toEqual(["Player 1", "Player 2", "Player 3"]);
    press("z", { ctrlKey: true });
    expect(e.saved()).toEqual([A(), B()]);
  });

  it("starts with the change made in review, which can be undone", () => {
    const moved = { ...A(), kpts: seen(-1, A(), { 0: [150, 120] }).kpts };
    const e = open({ start: { doc: { people: [moved, B()], add: null }, sel: { id: 0, k: 0 }, text: "Player 1: head taken" } });
    expect(screen.getByText("Player 1: head taken")).toBeInTheDocument();
    expect(e.saved()[0]).toEqual(moved);
    press("z", { ctrlKey: true });
    expect(e.saved()).toEqual([A(), B()]);
    press("Escape");
    expect(e.onCancel).toHaveBeenCalledTimes(1);
  });

  it("a click on the model's point takes it, a drag from there moves the picture", () => {
    const e = open({ pred: three() });
    e.drag([150, 120], [190, 160]);
    expect(e.saved()).toEqual([A(), B()]);
    e.click(152, 120);
    expect(e.saved()[0].kpts[0]).toEqual({ x: 150, y: 120, v: 2 });
    e.click(20, 400);
    expect(e.saved()).toHaveLength(3);
  });

  it("the labelled point is still the one to grab on its own dot", () => {
    const e = open({ pred: ready(seen(-1, A(), { 0: [106, 121] })) });
    e.drag([101, 101], [111, 111]);
    expect(e.saved()[0].kpts[0]).toEqual({ x: 110, y: 110, v: 2 });
  });

  it("v takes them off the picture: nothing there reacts any more", () => {
    const e = open({ pred: three() });
    press("v");
    expect(screen.getByRole("button", { name: /^Suggestions/ })).toHaveAttribute("aria-pressed", "false");
    e.click(150, 120); e.click(20, 400);
    expect(e.saved()).toEqual([A(), B()]);
  });

  it("does not argue with what the user has changed, also when the answer comes later", () => {
    const e = open({ pred: { status: "loading", people: [], error: "" } });
    expect(screen.getByText(/looking at the picture/)).toBeInTheDocument();
    press("p");
    expect(screen.getByText(/still looking/)).toBeInTheDocument();
    e.drag([100, 100], [60, 60]);
    e.click(450, 200); press("x");
    e.update({ pred: three() });
    expect(screen.getByText("✓ changed by you")).toBeInTheDocument();
    expect(cards()).toEqual(["Player 1", "New · 0.90"]); // B was deleted, and stays deleted
    expect(e.saved()).toEqual([{ ...A(), kpts: [{ x: 60, y: 60, v: 2 }, ...A().kpts.slice(1)], box: expect.anything() }]);
  });

  it("another model changes nothing in the labels", () => {
    const e = open({ pred: three() });
    press("p"); e.drag([400, 100], [380, 100]);
    const mine = e.saved();
    e.update({ pred: { status: "loading", people: [], error: "" }, model: "b.pt" });
    e.update({ pred: ready(), model: "b.pt" });
    expect(e.saved()).toEqual(mine);
    expect(screen.getAllByText("The model sees nobody here")).toHaveLength(2);
  });

  it("keeps quiet while somebody is being added", () => {
    const e = open({ pred: three() });
    press("n");
    expect(cards()).toEqual(["Player 1", "Player 2"]);
    e.click(150, 120); // the first point, not a suggestion
    press("p");
    expect(screen.getByText(/finish this person first/i)).toBeInTheDocument();
    expect(document.querySelector(".addhud")).toHaveTextContent("2/15");
    press("Escape");
    expect(e.saved()).toHaveLength(3);
    expect(e.saved().slice(0, 2)).toEqual([A(), B()]);
    expect(cards()).toContain("New · 0.90");
  });

  it("does not offer points of a hidden person on the picture; taking them shows the person", () => {
    const e = open({ pred: three() });
    fireEvent.click(screen.getAllByRole("button", { name: "hide" })[0]);
    e.click(150, 120);
    expect(e.saved()).toEqual([A(), B()]);
    press("p");
    expect(screen.getAllByRole("button", { name: "hide" })).toHaveLength(2);
  });

  it("an extra person can be selected, but not edited before they are added", () => {
    const e = open({ pred: three() });
    press("Tab", { shiftKey: true });
    expect(screen.getByRole("button", { name: /^New ·/ })).toHaveAttribute("aria-pressed", "true");
    press("x"); press("f");
    expect(screen.getByText("Press P to add this person first.")).toBeInTheDocument();
    press("p");
    expect(e.saved()).toHaveLength(3);
    expect(screen.getByRole("button", { name: /^Player 3/ })).toHaveAttribute("aria-pressed", "true");
  });

  it("while M is held, only the model's poses can be seen, and nothing can be grabbed", () => {
    const e = open({ pred: three() });
    press("m");
    expect(screen.getByText("What the model sees")).toBeInTheDocument();
    e.drag([100, 100], [150, 150]);
    fireEvent.contextMenu(e.canvas, { clientX: 400, clientY: 100, button: 2 });
    fireEvent.keyUp(document.body, { key: "m", code: "KeyM" });
    expect(screen.queryByText("What the model sees")).toBeNull();
    expect(e.saved()).toEqual([A(), B()]);
  });
});

it("? shows the shortcuts and Esc closes only them", () => {
  const { onCancel } = open();
  act(() => press("?", { code: "Slash", shiftKey: true }));
  expect(screen.getByRole("dialog", { name: "Shortcuts" })).toBeInTheDocument();
  press("Escape");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(onCancel).not.toHaveBeenCalled();
});
