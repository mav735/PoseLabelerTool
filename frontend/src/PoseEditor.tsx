import { useEffect, useRef, useState, type DragEvent, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { ActionButton } from "./ActionButton";
import { KPT_FULL_NAMES, KPT_SIDE, SIDE_COLORS, VIS_NAMES } from "./constants";
import {
  addPrediction, ADD_ORDER, changePerson, cycleVis, dragSides, isChanged, movePerson, movePoint, placeKpt,
  refit, removePerson, setVis, skipKpt, startAdd, stepBack, stopAdd, swapSides, takePrediction,
  type Doc, type EInstance,
} from "./editor";
import { EyeButton } from "./EyeButton";
import { HelpSheet } from "./HelpSheet";
import { begin, commit, redo, undo, type History } from "./history";
import { hitInstance, isUnplaced, nearestKpt, pick, type Hit, type Sel } from "./hits";
import { useHotkeys } from "./hotkeys";
import { InstanceCard } from "./InstanceCard";
import { useLive } from "./live";
import type { Prediction } from "./prediction";
import { drawEditor } from "./render";
import { capture, useViewport, type Camera } from "./viewport";

/** Presses that move less than this (screen px) are clicks. */
const CLICK_SLOP = 3;

interface Drag {
  what: Hit | { kind: "person"; id: number } | { kind: "pan" };
  /** Last cursor position for a pan; for the rest, where the press was. */
  cx: number; cy: number;
  /** The press in image coordinates, and the person as they were then. */
  x: number; y: number;
  from: EInstance | null;
  moved: boolean;
  tag: string;
}

/** "Left hip, the person's own left", in the colour the point has on the picture. */
function PointName({ k }: { k: number }) {
  const side = KPT_SIDE[k];
  return (
    <b style={{ color: SIDE_COLORS[side] }}>
      {KPT_FULL_NAMES[k] + (side === "mid" ? "" : `, the person's own ${side}`)}
    </b>
  );
}

function cursorFor(hit: Hit | null): string {
  if (!hit) return "default";
  if (hit.kind === "point") return "move";
  const { x, y } = hit.handle;
  if (y === null) return "ew-resize";
  if (x === null) return "ns-resize";
  return (x === 0) === (y === 1) ? "nwse-resize" : "nesw-resize";
}

export function PoseEditor({
  stem, imgW: W, imgH: H, img, gt0, pred, onRetryPred, camera, selected = null, showPred0 = false,
  notices, frozen = false, saving = false, onSave, onCancel,
}: {
  stem: string; imgW: number; imgH: number;
  img: HTMLImageElement | null;
  gt0: EInstance[];
  pred: Prediction;
  onRetryPred?: () => void;
  /** Start with this zoom, person and predictions, as they were in review. */
  camera?: Camera; selected?: number | null; showPred0?: boolean;
  notices?: ReactNode;
  /** Nothing can be changed: a save is running, or the image is no longer ours. */
  frozen?: boolean; saving?: boolean;
  onSave: (people: EInstance[]) => void;
  onCancel: () => void;
}) {
  const [history, historyRef, setHistory] = useLive<History<Doc>>(() => begin({ people: gt0, used: [], add: null }));
  const [sel, selRef, setSel] = useLive<Sel | null>(selected === null ? null : { id: selected, k: -1 });
  const [showGt, setShowGt] = useState(true);
  const [showPred, setShowPred] = useState(showPred0);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set()); // "gt3", "pred0"
  const [names, setNames] = useState(false);
  const [popup, setPopup] = useState<{ x: number; y: number; text: string } | null>(null);
  const [cursor, setCursor] = useState("default");
  const [space, spaceRef, setSpace] = useLive(false);
  const [asking, setAsking] = useState(false); // "discard your changes?"
  const [note, setNote] = useState("");
  const [help, setHelp] = useState(false);
  const [dropping, setDropping] = useState(false);
  const dragRef = useRef<Drag | null>(null);
  const dragCount = useRef(0);

  const { people, used, add } = history.now;
  const preds = pred.people.filter((p) => !used.includes(p.id));
  const shownOf = (doc: Doc) => showGt ? doc.people.filter((i) => !hidden.has("gt" + i.id)) : [];
  const shown = shownOf(history.now);
  const current = shown.find((i) => i.id === sel?.id) ?? null;
  const dirty = isChanged(people, gt0);

  const view = useViewport(W, H, draw, camera);
  function draw() {
    const ctx = view.begin();
    if (!ctx) return;
    const { t } = view.camera.current;
    if (img) ctx.drawImage(img, t.tx, t.ty, W * t.scale, H * t.scale);
    drawEditor(ctx, t, shown, showPred ? preds.filter((p) => !hidden.has("pred" + p.id)) : [], sel, names, !add);
  }

  // ── Changes ─────────────────────────────────────────────────────────────

  const doc = () => historyRef.current.now;
  const apply = (next: Doc, tag?: string) => setHistory(commit(historyRef.current, next, tag));
  const change = (id: number, f: (i: EInstance) => EInstance, tag?: string) => apply(changePerson(doc(), id, f), tag);
  /** The selected person, if there is one that can be seen. */
  const chosen = () => shownOf(doc()).find((i) => i.id === selRef.current?.id) ?? null;

  /** Every command ends a drag, which would otherwise go on with what it held before. */
  const command = (run: () => void) => () => {
    dragRef.current = null;
    setAsking(false);
    setNote("");
    setPopup(null);
    run();
  };

  function reveal(id: number) {
    setShowGt(true);
    setHidden((h) => { const n = new Set(h); n.delete("gt" + id); return n; });
  }

  const onPerson = (f: (i: EInstance) => EInstance) => command(() => {
    const p = chosen();
    if (p) change(p.id, f);
    else setNote("Select a person first.");
  });

  const newPerson = command(() => {
    if (doc().add) return;
    apply(startAdd(doc()));
    const { id } = doc().add!;
    reveal(id);
    setSel({ id, k: -1 });
  });

  const remove = command(() => {
    const id = selRef.current?.id;
    if (id === undefined) { setNote("Select a person first."); return; }
    if (doc().people.some((i) => i.id === id)) apply(removePerson(doc(), id));
    else setHistory(stopAdd(historyRef.current)); // a new person without a point yet
    setSel(null);
  });

  const addPred = (predId: number) => command(() => {
    const p = preds.find((i) => i.id === predId);
    if (!p) return;
    const r = addPrediction(doc(), p);
    apply(r.doc);
    reveal(r.id);
    if (!r.doc.add) setSel({ id: r.id, k: -1 });
  })();

  const usePred = command(() => {
    if (pred.status !== "ready") {
      setNote({ off: "No model is chosen.", loading: "The prediction is not ready yet.", failed: "The prediction failed." }[pred.status]);
      return;
    }
    const stopped = stopAdd(historyRef.current);
    const r = takePrediction(stopped.now, preds, chosen()?.id ?? null);
    if ("why" in r) { setNote(r.why); return; }
    setHistory(commit(stopped, r.doc));
    reveal(r.id);
    setSel({ id: r.id, k: -1 });
  });

  const nudge = (dx: number, dy: number) => command(() => {
    const p = chosen(), k = selRef.current?.k ?? -1;
    if (!p || k < 0) return;
    if (isUnplaced(p.kpts[k])) { setNote("This point has no place yet. Press 1 or 2."); return; }
    change(p.id, (i) => movePoint(i, k, i.kpts[k].x + dx, i.kpts[k].y + dy, W, H), `nudge${p.id}:${k}`);
  });

  const makeVis = (v: number) => command(() => {
    const p = chosen(), k = selRef.current?.k ?? -1;
    if (p && k >= 0) change(p.id, (i) => setVis(i, k, v, W, H));
    else setNote("Select a point first, with a click or [ ].");
  });

  const travel = (go: (h: History<Doc>) => History<Doc>) => command(() => setHistory(go(historyRef.current)));

  // ── Selection and view ──────────────────────────────────────────────────

  const stepPerson = (dir: 1 | -1) => command(() => {
    const list = shownOf(doc());
    if (list.length === 0) return;
    const at = list.findIndex((i) => i.id === selRef.current?.id);
    const next = list[at < 0 ? (dir > 0 ? 0 : list.length - 1) : (at + dir + list.length) % list.length];
    setSel({ id: next.id, k: -1 });
    if (next.box && view.isZoomed()) view.zoomTo(next.box);
  });

  const stepPoint = (dir: 1 | -1) => command(() => {
    const p = chosen() ?? shownOf(doc())[0];
    if (!p) return;
    const at = p.id === selRef.current?.id ? ADD_ORDER.indexOf(selRef.current.k) : -1;
    const n = ADD_ORDER.length;
    setSel({ id: p.id, k: ADD_ORDER[at < 0 ? (dir > 0 ? 0 : n - 1) : (at + dir + n) % n] });
  });

  const zoomTo = (id?: number) => command(() => {
    const p = shownOf(doc()).find((i) => i.id === (id ?? selRef.current?.id)) ?? shownOf(doc())[0];
    if (!p?.box) return;
    if (p.id !== selRef.current?.id) setSel({ id: p.id, k: -1 });
    view.zoomTo(p.box);
  });

  function toggleGt(on: boolean) {
    if (!on) { setHistory(stopAdd(historyRef.current)); setSel(null); }
    setShowGt(on);
  }

  function toggleHidden(key: string) {
    if (!hidden.has(key) && key === "gt" + selRef.current?.id) setSel(null);
    if (!hidden.has(key) && key === "gt" + doc().add?.id) setHistory(stopAdd(historyRef.current));
    setHidden((h) => { const n = new Set(h); if (!n.delete(key)) n.add(key); return n; });
  }

  // ── Leaving ─────────────────────────────────────────────────────────────

  const save = command(() => onSave(stopAdd(historyRef.current).now.people));

  function leave() {
    if (dirty && !asking) { setNote(""); setAsking(true); } else onCancel();
  }
  function escape() {
    dragRef.current = null;
    if (doc().add) command(() => setHistory(stopAdd(historyRef.current)))();
    else leave();
  }

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  // ── Keys ────────────────────────────────────────────────────────────────

  const arrows = ([["ArrowLeft", -1, 0], ["ArrowRight", 1, 0], ["ArrowUp", 0, -1], ["ArrowDown", 0, 1]] as const)
    .flatMap(([key, dx, dy]) => [
      { key, run: nudge(dx, dy), repeat: true },
      { key, shift: true, run: nudge(5 * dx, 5 * dy), repeat: true },
    ]);

  useHotkeys([
    { key: "Enter", run: save },
    { key: "Escape", run: escape },
    { key: "z", ctrl: true, run: travel(undo) },
    { key: "z", ctrl: true, shift: true, run: travel(redo) },
    { key: "y", ctrl: true, run: travel(redo) },
    { key: "n", run: newPerson },
    { key: "s", run: command(() => apply(skipKpt(doc()))) },
    { key: "Backspace", run: command(() => apply(stepBack(doc(), W, H))) },
    { key: "x", run: remove },
    { key: "p", run: usePred },
    { key: "f", run: onPerson(swapSides) },
    { key: "b", run: onPerson((i) => refit(i, W, H)) },
    { key: "1", run: makeVis(2) }, { key: "2", run: makeVis(1) }, { key: "3", run: makeVis(0) },
    { key: "]", run: stepPoint(1) }, { key: "[", run: stepPoint(-1) },
    { key: "Tab", run: stepPerson(1) }, { key: "Tab", shift: true, run: stepPerson(-1) },
    { key: "z", run: zoomTo() },
    { key: "0", run: view.fit },
    { key: "h", run: () => setNames((n) => !n) },
    { key: "?", run: () => setHelp(true) },
    { key: " ", run: () => setSpace(true) },
    ...arrows,
  ], !frozen && !help);

  useEffect(() => {
    const up = (e: KeyboardEvent) => { if (e.key === " ") setSpace(false); };
    const blur = () => setSpace(false);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => { window.removeEventListener("keyup", up); window.removeEventListener("blur", blur); };
  }, [setSpace]);

  // ── Pointer ─────────────────────────────────────────────────────────────

  function onPointerDown(e: PointerEvent) {
    if (frozen || dragRef.current) return;
    setPopup(null);
    const { x, y } = view.at(e);
    const start = (what: Drag["what"]) => {
      const from = what.kind === "pan" ? null : doc().people.find((i) => i.id === what.id) ?? null;
      dragRef.current = { what, cx: e.clientX, cy: e.clientY, x, y, from, moved: false, tag: `drag${++dragCount.current}` };
      capture(e);
    };
    if (e.button === 1 || (e.button === 0 && spaceRef.current)) { start({ kind: "pan" }); return; }
    if (e.button !== 0 || e.ctrlKey) return;
    setAsking(false); setNote("");
    if (doc().add) {
      const { id, idx } = doc().add!;
      apply(placeKpt(doc(), x, y, W, H));
      setSel({ id, k: ADD_ORDER[idx] });
      return;
    }
    const list = shownOf(doc());
    const mine = chosen();
    if (e.shiftKey) {
      const id = mine && hitInstance([mine], x, y) !== null ? mine.id : hitInstance(list, x, y);
      if (id !== null) { setSel({ id, k: -1 }); start({ kind: "person", id }); return; }
    }
    const hit = pick(list, mine?.id ?? null, x, y, view.camera.current.t.scale);
    if (hit?.kind === "point") setSel({ id: hit.id, k: hit.k });
    start(hit ?? { kind: "pan" });
  }

  function onPointerMove(e: PointerEvent) {
    const d = dragRef.current;
    if (!d) { if (!frozen) hover(e); return; }
    if (!d.moved && Math.hypot(e.clientX - d.cx, e.clientY - d.cy) < CLICK_SLOP) return;
    d.moved = true;
    const { what, from } = d;
    if (what.kind === "pan") {
      view.pan(e.clientX - d.cx, e.clientY - d.cy);
      d.cx = e.clientX; d.cy = e.clientY;
      return;
    }
    if (!from) return;
    // From where the press was, so that a drag there and back changes nothing.
    const p = view.at(e), dx = p.x - d.x, dy = p.y - d.y;
    change(from.id, () => {
      if (what.kind === "point") return movePoint(from, what.k, from.kpts[what.k].x + dx, from.kpts[what.k].y + dy, W, H);
      return what.kind === "side" ? dragSides(from, what.handle, dx, dy, W, H) : movePerson(from, dx, dy, W, H);
    }, d.tag);
  }

  function onPointerUp(e: PointerEvent) {
    const d = dragRef.current;
    dragRef.current = null;
    if (d?.what.kind !== "pan" || d.moved || e.button !== 0 || spaceRef.current) return;
    const id = hitInstance(shownOf(doc()), d.x, d.y);
    setSel(id === null ? null : { id, k: -1 });
  }

  function hover(e: PointerEvent) {
    const { x, y } = view.at(e), { scale } = view.camera.current.t;
    const hit = pick(shownOf(doc()), chosen()?.id ?? null, x, y, scale);
    setCursor(doc().add ? "crosshair" : cursorFor(hit));
    if (hit?.kind !== "point") { setPopup(null); return; }
    const v = doc().people.find((i) => i.id === hit.id)!.kpts[hit.k].v;
    setPopup({ x: e.clientX + 10, y: e.clientY - 10, text: `${KPT_FULL_NAMES[hit.k]}: ${VIS_NAMES[v]}` });
  }

  function onContextMenu(e: MouseEvent) {
    e.preventDefault();
    if (frozen || dragRef.current) return;
    const { x, y } = view.at(e);
    const hit = nearestKpt(shownOf(doc()), x, y, view.camera.current.t.scale);
    if (!hit) return;
    command(() => change(hit.id, (i) => cycleVis(i, hit.k, W, H)))();
    setSel({ id: hit.id, k: hit.k });
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDropping(false);
    const id = parseInt(e.dataTransfer.getData("text/plain"), 10);
    if (!Number.isNaN(id)) addPred(id);
  }

  // ── Screen ──────────────────────────────────────────────────────────────

  const lock = frozen || help ? { inert: "" } : {};
  const allOn = showGt || showPred;
  const point = current && sel && sel.k >= 0 ? current.kpts[sel.k] : null;
  const player = current ? `Player ${people.indexOf(current) + 1}` : "";

  return (
    <div className="review">
      <div className="topbar" {...lock}>
        <span className="chip">EDIT</span>
        <span className="stem" title={stem}>{stem}</span>
        {add ? (
          <span className="addhud">
            Place: <PointName k={ADD_ORDER[add.idx]} /> {add.idx + 1}/15
            <kbd>S</kbd> skip <kbd>⌫</kbd> back <kbd>Esc</kbd> end
          </span>
        ) : point && sel ? (
          <span className="addhud">
            {player}: <PointName k={sel.k} />, {isUnplaced(point) ? "absent, press 1 or 2 to place it" : VIS_NAMES[point.v]}
          </span>
        ) : current ? <span className="addhud">{player}</span> : null}
        {note && <span className="note" role="status">{note}</span>}
        <div className="spacer" />
        {!add && <span className="hint">drag a point · Shift+drag a person · right-click: visibility · [ ] points</span>}
        <button type="button" className="action-btn" title="All shortcuts" onClick={() => setHelp(true)}>Help<kbd>?</kbd></button>
      </div>
      {notices}
      <div className="canvas-wrap" {...lock}>
        <canvas ref={view.canvasRef} aria-label="Pose editor"
          style={{ cursor: space ? "grab" : add ? "crosshair" : cursor }}
          onWheel={view.onWheel} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}
          onPointerCancel={() => { dragRef.current = null; }} onPointerLeave={() => setPopup(null)}
          onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); /* no autoscroll */ }}
          onContextMenu={onContextMenu} />
        {popup && <div className="popup" style={{ left: popup.x, top: popup.y }}>{popup.text}</div>}
      </div>
      <div className="sidebar" {...lock}>
        <div className="side-head">
          <span>Labels <span className="mono">{people.length}</span></span>
          <EyeButton on={showGt} title="GT" onToggle={() => toggleGt(!showGt)} />
        </div>
        <div className={"dropzone" + (dropping ? " drop-active" : "")}
             onDragOver={(e) => { e.preventDefault(); setDropping(true); }}
             onDragLeave={() => setDropping(false)} onDrop={onDrop}>
          {people.length === 0 && <div className="side-empty">Nobody yet. Press N, or drag a prediction here.</div>}
          {people.map((inst, i) => (
            <InstanceCard key={inst.id} label={`Player ${i + 1}`} source="gt" vs={inst.kpts.map((k) => k.v)}
              selected={current === inst} onZoom={zoomTo(inst.id)}
              onSelect={command(() => { reveal(inst.id); setSel({ id: inst.id, k: -1 }); })}
              hidden={hidden.has("gt" + inst.id)} onToggleHide={() => toggleHidden("gt" + inst.id)} />
          ))}
        </div>
        <div className="side-head">
          <span>Predictions <span className="mono">{preds.length}</span></span>
          <EyeButton on={showPred} title="Predicted" onToggle={() => setShowPred(!showPred)} />
        </div>
        {preds.length === 0 && (
          <div className="side-empty">
            {{
              off: "No model is chosen.", loading: "Waiting for the model…",
              failed: `Prediction failed: ${pred.error}`,
              ready: pred.people.length > 0 ? "All predictions are used." : "The model found nobody.",
            }[pred.status]}
            {pred.status === "failed" && onRetryPred && <button type="button" onClick={onRetryPred}>Retry</button>}
          </div>
        )}
        {preds.map((inst) => (
          <InstanceCard key={inst.id} label={`Pred ${inst.id + 1}`} source="pred" vs={inst.kpts.map((k) => k.v)}
            onDragStart={(e) => e.dataTransfer.setData("text/plain", String(inst.id))} onAdd={() => addPred(inst.id)}
            hidden={hidden.has("pred" + inst.id)} onToggleHide={() => toggleHidden("pred" + inst.id)} />
        ))}
      </div>
      <div className="actionbar" {...lock}>
        {asking ? (
          <div className="ask" role="alert">
            <span>Discard your changes to this image?</span>
            <ActionButton title="Go back to editing" onAct={() => setAsking(false)}>Keep editing</ActionButton>
            <ActionButton kind="drop" dot hotkey="Esc" title="Leave without saving" onAct={onCancel}>Discard</ActionButton>
          </div>
        ) : (
          <>
            <ActionButton kind="main" hotkey="↵" title="Save the labels and go to the next image" onAct={save}>
              {saving ? "Saving…" : "Save"}
            </ActionButton>
            <ActionButton hotkey="Esc" title="Leave the editor without saving" onAct={leave}>Cancel</ActionButton>
            <span className="action-divider" />
            <ActionButton hotkey="N" title="Add a person, point by point" disabled={Boolean(add)} onAct={newPerson}>New</ActionButton>
            <ActionButton hotkey="X" title="Delete the selected person" disabled={!sel} onAct={remove}>Delete</ActionButton>
            <ActionButton hotkey="P" title="Put the prediction in place of the selected person" disabled={preds.length === 0} onAct={usePred}>Use pred</ActionButton>
            <ActionButton hotkey="F" title="Swap the left and right points of the selected person" disabled={!current} onAct={onPerson(swapSides)}>Flip L/R</ActionButton>
            <ActionButton hotkey="B" title="Fit the box to the labelled points" disabled={!current} onAct={onPerson((i) => refit(i, W, H))}>Fit box</ActionButton>
            <span className="action-divider" />
            <ActionButton many title="Undo (Ctrl+Z)" disabled={history.past.length === 0} onAct={travel(undo)}>Undo</ActionButton>
            <ActionButton many title="Redo (Ctrl+Shift+Z)" disabled={history.next.length === 0} onAct={travel(redo)}>Redo</ActionButton>
          </>
        )}
        <div className="spacer" />
        <span className="vis-all muted">All <EyeButton on={allOn} title="All" onToggle={() => { toggleGt(!allOn); setShowPred(!allOn); }} /></span>
      </div>
      {help && <HelpSheet onClose={() => setHelp(false)} />}
    </div>
  );
}
