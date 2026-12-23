import { describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { keyOf, useHotkeys, type Hotkey } from "./hotkeys";

function Probe({ keys, enabled }: { keys: Hotkey[]; enabled?: boolean }) {
  useHotkeys(keys, enabled);
  return <><button>b</button><input aria-label="i" /></>;
}

describe("keyOf", () => {
  const ev = (key: string, code: string, shiftKey = false) => ({ key, code, shiftKey });
  it("uses the physical key on a non-Latin layout", () => expect(keyOf(ev("л", "KeyK"))).toBe("k"));
  it("follows the letter on a Latin layout", () => expect(keyOf(ev("a", "KeyQ"))).toBe("a"));
  it("ignores Caps Lock", () => expect(keyOf(ev("K", "KeyK"))).toBe("k"));
  it("finds ? on a Cyrillic layout", () => expect(keyOf(ev(",", "Slash", true))).toBe("?"));
  it("keeps named keys", () => expect(keyOf(ev("Enter", "Enter"))).toBe("Enter"));
});

describe("useHotkeys", () => {
  it("leaves browser shortcuts alone", () => {
    const run = vi.fn();
    render(<Probe keys={[{ key: "c", run }]} />);
    for (const mod of ["ctrlKey", "metaKey", "altKey"]) {
      expect(fireEvent.keyDown(window, { key: "c", code: "KeyC", [mod]: true })).toBe(true);
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("ignores a held key unless the shortcut allows it", () => {
    const drop = vi.fn(), nudge = vi.fn();
    render(<Probe keys={[{ key: "d", run: drop }, { key: "ArrowUp", run: nudge, repeat: true }]} />);
    fireEvent.keyDown(window, { key: "d", code: "KeyD", repeat: true });
    fireEvent.keyDown(window, { key: "ArrowUp", code: "ArrowUp", repeat: true });
    expect(drop).not.toHaveBeenCalled();
    expect(nudge).toHaveBeenCalledTimes(1);
  });

  it("works while a button has the focus, but not while typing", () => {
    const run = vi.fn();
    const { getByText, getByLabelText } = render(<Probe keys={[{ key: "Enter", run }]} />);
    expect(fireEvent.keyDown(getByText("b"), { key: "Enter", code: "Enter" })).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(getByLabelText("i"), { key: "Enter", code: "Enter" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("tells Ctrl+Z from Ctrl+Shift+Z", () => {
    const undo = vi.fn(), redo = vi.fn();
    render(<Probe keys={[{ key: "z", ctrl: true, run: undo }, { key: "z", ctrl: true, shift: true, run: redo }]} />);
    fireEvent.keyDown(window, { key: "Z", code: "KeyZ", ctrlKey: true, shiftKey: true });
    expect(undo).not.toHaveBeenCalled();
    expect(redo).toHaveBeenCalledTimes(1);
  });

  it("is silent when disabled", () => {
    const run = vi.fn();
    render(<Probe keys={[{ key: "k", run }]} enabled={false} />);
    fireEvent.keyDown(window, { key: "k", code: "KeyK" });
    expect(run).not.toHaveBeenCalled();
  });
});
