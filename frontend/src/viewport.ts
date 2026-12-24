import { useLayoutEffect, useMemo, useRef, type PointerEvent, type WheelEvent } from "react";
import type { Box } from "./editor";
import {
  isZoomed, panBy, reset, resized, screenToImage, WHEEL_STEP, zoomAt, zoomToBox, type Transform,
} from "./transform";

/** Where the camera is, and the size of the canvas it was set for, in CSS pixels. */
export interface Camera { t: Transform; w: number; h: number; }

/** A canvas showing an image of imgW x imgH with zoom and pan. It follows its
    container, is sharp on high-density screens, and calls `draw` whenever the
    picture has to be painted again. `onMove`: somebody zoomed or moved it here. */
export function useViewport(imgW: number, imgH: number, draw: () => void, initial?: Camera, onMove?: (camera: Camera) => void) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const camera = useRef<Camera>(initial ?? { t: { scale: 1, tx: 0, ty: 0 }, w: 0, h: 0 });
  const latest = useRef({ imgW, imgH, draw, onMove });
  latest.current = { imgW, imgH, draw, onMove };

  const view = useMemo(() => {
    const move = (t: Transform) => {
      camera.current = { ...camera.current, t };
      latest.current.draw();
      latest.current.onMove?.(camera.current);
    };
    const dims = () => [camera.current.w, camera.current.h, latest.current.imgW, latest.current.imgH] as const;
    return {
      canvasRef,
      camera,
      /** Clears the canvas. The caller then draws in CSS pixels. */
      begin(): CanvasRenderingContext2D | null {
        const c = canvasRef.current, ctx = c?.getContext("2d");
        if (!c || !ctx) return null;
        const { w, h } = camera.current;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, c.width, c.height);
        ctx.setTransform(c.width / (w || 1), 0, 0, c.height / (h || 1), 0, 0);
        return ctx;
      },
      /** The point of the image under the cursor. */
      at(e: { clientX: number; clientY: number }) {
        const r = canvasRef.current!.getBoundingClientRect();
        return screenToImage(camera.current.t, e.clientX - r.left, e.clientY - r.top);
      },
      pan: (dx: number, dy: number) => move(panBy(camera.current.t, dx, dy, ...dims())),
      fit: () => move(reset(...dims())),
      zoomTo: (box: Box) => move(zoomToBox(box, ...dims())),
      /** The same part of the image as on another canvas, whatever their sizes. */
      show(from: Camera) {
        const { w, h } = camera.current;
        camera.current = { t: resized(from.t, from, { w, h }, latest.current.imgW, latest.current.imgH), w, h };
        latest.current.draw();
      },
      isZoomed: () => isZoomed(camera.current.t, ...dims()),
      /** When zoomed in, goes to where something has just changed; null: in several places. */
      follow(box: Box | null) {
        if (!isZoomed(camera.current.t, ...dims())) return;
        move(box ? zoomToBox(box, ...dims()) : reset(...dims()));
      },
      onWheel(e: WheelEvent) {
        const r = canvasRef.current!.getBoundingClientRect();
        const factor = e.deltaY < 0 ? WHEEL_STEP : 1 / WHEEL_STEP;
        move(zoomAt(camera.current.t, e.clientX - r.left, e.clientY - r.top, factor, ...dims()));
      },
    };
  }, []);

  useLayoutEffect(() => {
    const canvas = canvasRef.current!;
    const measure = () => {
      const w = canvas.clientWidth, h = canvas.clientHeight;
      const density = window.devicePixelRatio || 1;
      const bw = Math.round(w * density), bh = Math.round(h * density);
      const old = camera.current;
      if (old.w === w && old.h === h && canvas.width === bw && canvas.height === bh) return;
      canvas.width = bw; canvas.height = bh;
      camera.current = { t: resized(old.t, old, { w, h }, latest.current.imgW, latest.current.imgH), w, h };
      latest.current.draw();
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(canvas);
    window.addEventListener("resize", measure); // browser zoom changes the density
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, []);

  // After every render, so that the canvas never lags behind the state.
  useLayoutEffect(() => { latest.current.draw(); });

  return view;
}

/** Presses that move less than this (screen px) are clicks. */
export const CLICK_SLOP = 3;

/** Keeps a drag going when the cursor leaves the canvas. */
export function capture(e: PointerEvent): void {
  e.currentTarget.setPointerCapture?.(e.pointerId);
}
