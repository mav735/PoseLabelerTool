export interface Transform { scale: number; tx: number; ty: number; }
export const ZOOM_MIN = 1;
export const ZOOM_MAX = 16;
export const WHEEL_STEP = 1.25;

export function fitScale(cw: number, ch: number, iw: number, ih: number): number {
  return Math.min(cw / iw, ch / ih);
}

export function imageToScreen(t: Transform, ix: number, iy: number) {
  return { x: ix * t.scale + t.tx, y: iy * t.scale + t.ty };
}

export function screenToImage(t: Transform, sx: number, sy: number) {
  return { x: (sx - t.tx) / t.scale, y: (sy - t.ty) / t.scale };
}

export function clampTransform(t: Transform, cw: number, ch: number, iw: number, ih: number): Transform {
  let { tx, ty } = t;
  const dw = iw * t.scale, dh = ih * t.scale;
  if (dw <= cw) tx = (cw - dw) / 2;
  else tx = Math.min(0, Math.max(cw - dw, tx));
  if (dh <= ch) ty = (ch - dh) / 2;
  else ty = Math.min(0, Math.max(ch - dh, ty));
  return { scale: t.scale, tx, ty };
}

export function reset(cw: number, ch: number, iw: number, ih: number): Transform {
  const scale = fitScale(cw, ch, iw, ih);
  return clampTransform({ scale, tx: 0, ty: 0 }, cw, ch, iw, ih);
}

export function zoomAt(t: Transform, sx: number, sy: number, factor: number,
                       cw: number, ch: number, iw: number, ih: number): Transform {
  const fit = fitScale(cw, ch, iw, ih);
  const newScale = Math.min(fit * ZOOM_MAX, Math.max(fit * ZOOM_MIN, t.scale * factor));
  const p = screenToImage(t, sx, sy);
  const tx = sx - p.x * newScale;
  const ty = sy - p.y * newScale;
  return clampTransform({ scale: newScale, tx, ty }, cw, ch, iw, ih);
}

export function panBy(t: Transform, dx: number, dy: number,
                      cw: number, ch: number, iw: number, ih: number): Transform {
  return clampTransform({ scale: t.scale, tx: t.tx + dx, ty: t.ty + dy }, cw, ch, iw, ih);
}

export function isZoomed(t: Transform, cw: number, ch: number, iw: number, ih: number): boolean {
  return t.scale > fitScale(cw, ch, iw, ih) * 1.01;
}

/** The transform that puts this image point in the middle of the canvas. */
function centredOn(ix: number, iy: number, scale: number, cw: number, ch: number, iw: number, ih: number): Transform {
  return clampTransform({ scale, tx: cw / 2 - ix * scale, ty: ch / 2 - iy * scale }, cw, ch, iw, ih);
}

/** Frames a box, with a quarter of its size left free on every side. */
export function zoomToBox(box: [number, number, number, number],
                          cw: number, ch: number, iw: number, ih: number): Transform {
  const bw = Math.max(1, Math.abs(box[2] - box[0])), bh = Math.max(1, Math.abs(box[3] - box[1]));
  const fit = fitScale(cw, ch, iw, ih);
  const scale = Math.min(fit * ZOOM_MAX, Math.max(fit * ZOOM_MIN, Math.min(cw / bw, ch / bh) / 1.5));
  return centredOn((box[0] + box[2]) / 2, (box[1] + box[3]) / 2, scale, cw, ch, iw, ih);
}

/** The same view on a canvas of another size: same centre, same zoom relative to the full picture. */
export function resized(t: Transform, from: { w: number; h: number }, to: { w: number; h: number },
                        iw: number, ih: number): Transform {
  if (!from.w || !from.h || !t.scale) return reset(to.w, to.h, iw, ih);
  const c = screenToImage(t, from.w / 2, from.h / 2);
  const scale = t.scale * fitScale(to.w, to.h, iw, ih) / fitScale(from.w, from.h, iw, ih);
  return centredOn(c.x, c.y, scale, to.w, to.h, iw, ih);
}
