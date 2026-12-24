import { act, render } from "@testing-library/react";
import { afterAll, beforeAll, expect, it } from "vitest";
import { screenToImage } from "./transform";
import { useViewport } from "./viewport";

const sizes: [string, () => number][] = [["clientWidth", () => 400], ["clientHeight", () => 300]];
const old = sizes.map(([side]) => Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, side));
beforeAll(() => {
  // The second canvas is half as big.
  for (const [side, of] of sizes) {
    Object.defineProperty(HTMLCanvasElement.prototype, side, {
      configurable: true, get(this: HTMLCanvasElement) { return of() / (this.id === "b" ? 2 : 1); },
    });
  }
});
afterAll(() => {
  sizes.forEach(([side], i) => {
    if (old[i]) Object.defineProperty(HTMLCanvasElement.prototype, side, old[i]);
    else delete (HTMLCanvasElement.prototype as unknown as Record<string, unknown>)[side];
  });
});

type View = ReturnType<typeof useViewport>;
let a: View, b: View;
function Two() {
  a = useViewport(800, 600, () => {}, undefined, (camera) => b.show(camera));
  b = useViewport(800, 600, () => {}, undefined, (camera) => a.show(camera));
  return <><canvas id="a" ref={a.canvasRef} /><canvas id="b" ref={b.canvasRef} /></>;
}
const middle = ({ camera: { current: { t, w, h } } }: View) => {
  const { x, y } = screenToImage(t, w / 2, h / 2);
  return [Math.round(x), Math.round(y)];
};

it("two linked canvases show the same part of the image, whichever one was moved", () => {
  render(<Two />);
  act(() => a.zoomTo([300, 200, 400, 300]));
  expect(middle(a)).toEqual([350, 250]);
  expect(middle(b)).toEqual([350, 250]);
  expect(a.camera.current.t.scale).toBeCloseTo(2 * b.camera.current.t.scale);
  act(() => b.pan(-10, 0));
  expect(middle(b)).toEqual(middle(a));
  expect(middle(a)[0]).toBeGreaterThan(350);
  act(() => a.fit());
  expect(b.isZoomed()).toBe(false);
});
