import { describe, it, expect } from "vitest";
import { begin, commit, redo, undo } from "./history";

describe("history", () => {
  it("walks back and forth", () => {
    let h = commit(commit(begin(1), 2), 3);
    h = undo(undo(h));
    expect(h.now).toBe(1);
    expect(undo(h)).toBe(h);
    h = redo(redo(h));
    expect(h.now).toBe(3);
    expect(redo(h)).toBe(h);
  });
  it("forgets the redo steps after a new change", () => {
    const h = commit(undo(commit(begin(1), 2)), 5);
    expect(redo(h).now).toBe(5);
    expect(undo(h).now).toBe(1);
  });
  it("makes one step of changes with the same tag", () => {
    let h = begin(0);
    for (const n of [1, 2, 3]) h = commit(h, n, "drag1");
    h = commit(h, 4, "drag2");
    expect(undo(h).now).toBe(3);
    expect(undo(undo(h)).now).toBe(0);
  });
  it("does not glue a change onto a step reached by undo", () => {
    let h = commit(commit(begin(0), 1, "n"), 2);
    h = commit(undo(h), 9, "n");
    expect(undo(h).now).toBe(1);
  });
  it("records nothing when nothing changed", () => {
    const h = begin(1);
    expect(commit(h, 1)).toBe(h);
  });
});
