import { it, expect } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import { useHeld } from "./held";
import { useHotkeys } from "./hotkeys";

let held = false;
function Probe() {
  const m = useHeld("m");
  held = m.held;
  useHotkeys([{ key: "m", run: m.press }]);
  return null;
}
const key = (type: "keyDown" | "keyUp", more = {}) => fireEvent[type](document.body, { key: "m", code: "KeyM", ...more });

it("lasts from the key going down to the key going up, on any layout", () => {
  render(<Probe />);
  key("keyDown");
  key("keyDown", { repeat: true });
  expect(held).toBe(true);
  key("keyUp", { key: "x", code: "KeyX" });
  expect(held).toBe(true);
  key("keyUp", { key: "ь" });
  expect(held).toBe(false);
});

it("ends when the window loses the focus, and a repeat does not bring it back", () => {
  render(<Probe />);
  key("keyDown");
  act(() => { window.dispatchEvent(new Event("blur")); });
  expect(held).toBe(false);
  key("keyDown", { repeat: true });
  expect(held).toBe(false);
});
