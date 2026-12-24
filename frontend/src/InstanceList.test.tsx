import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { Box, EInstance } from "./editor";
import { InstanceList } from "./InstanceList";
import type { Prediction, PredInstance } from "./prediction";
import { compare } from "./suggest";

const person = (id: number, x: number): EInstance => ({
  id, box: [x, 100, x + 100, 300], kpts: Array.from({ length: 15 }, (_, i) => ({ x: x + 50, y: 110 + 10 * i, v: 2 })),
});
const seen = (id: number, like: EInstance, moved = 0): PredInstance => ({
  id, conf: 0.874, box: like.box as Box, kpts: like.kpts.map((k, i) => i < moved ? { ...k, x: k.x + 40 } : k),
});
const people = [person(0, 0), person(1, 120), person(2, 240), person(3, 360)];
const ready = (...preds: PredInstance[]): Prediction => ({ status: "ready", people: preds, error: "" });

function list(pred: Prediction, props: Partial<Parameters<typeof InstanceList>[0]> = {}) {
  const on = { onSelect: vi.fn(), onZoom: vi.fn(), onTake: vi.fn(), onTakeAll: vi.fn(), onRetry: vi.fn() };
  render(<InstanceList people={people} pred={pred} selected={null} empty="Nobody."
    suggestions={pred.status === "ready" ? compare(people, pred.people, people) : null} {...on} {...props} />);
  return on;
}
const opinions = () => [...document.querySelectorAll(".opinion")].map((o) => o.textContent);
const line = () => document.querySelector(".model-line")!;

describe("InstanceList", () => {
  const all = ready(seen(-1, people[0]), seen(-2, people[1], 1), seen(-3, people[2], 9), seen(-4, person(9, 500)));

  it("says about everybody what the model thinks, extra people last", () => {
    list(all);
    expect(opinions()).toEqual(
      ["✓ same as the model", "1 point differs", "Different pose", "The model sees nobody here", "Not in the labels"]);
    expect(screen.getByRole("button", { name: /^New · 0.87/ })).toBeInTheDocument();
    expect(line()).toHaveTextContent("3 suggestions");
  });

  it("has nothing to take from a model that is not sure", () => {
    list(ready({ ...seen(-1, people[0], 9), conf: 0.4 }));
    expect(opinions()[0]).toBe("The model is not sure here");
    expect(line()).toHaveTextContent("Nothing to suggest");
    expect(document.querySelector(".inst-take")).toBeNull();
  });

  it("points out whose suggestion P takes", () => {
    const next = () => document.querySelector(".inst-take.next")!.getAttribute("aria-label");
    list(all, { selected: 2 });
    expect(document.querySelectorAll(".inst-take")).toHaveLength(3);
    expect(next()).toBe("Take the suggestion for Player 3");
    document.body.innerHTML = "";
    list(all, { selected: 3 });
    expect(next()).toBe("Take the suggestion for New · 0.87");
  });

  it("takes one, or all of them", () => {
    const on = list(all);
    fireEvent.click(screen.getByRole("button", { name: /for New/ }));
    expect(on.onTake).toHaveBeenCalledWith(-4);
    fireEvent.click(screen.getByRole("button", { name: /^Take all/ }));
    expect(on.onTakeAll).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ status: "off", people: [], error: "" }, "No model, no suggestions"],
    [{ status: "loading", people: [], error: "" }, "The model is looking at the picture…"],
    [ready(), "The model found nobody"],
    [ready(...people.map((p, i) => seen(-1 - i, p))), "✓ The model agrees"],
    [ready(seen(-1, people[0])), "Nothing to suggest"],
  ] as [Prediction, string][])("says where the model stands: %#", (pred, text) => {
    list(pred);
    expect(line()).toHaveTextContent(text);
  });

  it("offers to ask a model again that failed, and keeps the lines free", () => {
    const { onRetry } = list({ status: "failed", people: [], error: "the model failed on this image" });
    expect(line()).toHaveTextContent("No suggestions: the model failed on this image");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(opinions()).toHaveLength(4);
  });
});
