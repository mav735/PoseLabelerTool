import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { ActionButton } from "./ActionButton";
import {
  ApiError, explain, imageUrl, isLeased, lease, release, stats as apiStats, submit, undo,
} from "./api";
import { KPT_FULL_NAMES, VIS_NAMES } from "./constants";
import { toSubmit, type EInstance } from "./editor";
import { HelpSheet } from "./HelpSheet";
import { nearestKpt } from "./hits";
import { useHotkeys } from "./hotkeys";
import { useImage } from "./image";
import { InstanceList } from "./InstanceList";
import { useLease } from "./lease";
import { useLive } from "./live";
import { Notices, type Notice } from "./Notices";
import { PoseEditor } from "./PoseEditor";
import { usePrediction } from "./prediction";
import { denormGT, drawOverlay, inView, VIEWS } from "./render";
import type { Action, LabelPayload, Task, View } from "./types";
import { capture, useViewport, type Camera } from "./viewport";

type Active = LabelPayload & { lease_id: number };
type Stats = { total: number; done: number; leased: number; todo: number };

/** What the editor was opened with. Saving uses this, not whatever is current by then. */
interface Editing {
  image: Active;
  img: HTMLImageElement;
  gt: EInstance[];
  camera: Camera;
  selected: number | null;
  showPred: boolean;
}

const DONE: Record<Action, string> = {
  keep: "Kept", drop: "Dropped", clear: "Cleared", edit: "Saved", replace: "Replaced",
};

function flagText({ score, reason }: NonNullable<LabelPayload["flag"]>): string {
  return [score === null ? "" : score.toFixed(2), reason].filter(Boolean).join(" · ");
}

export function ReviewView({ user, dataset, task, first, model = "", onExhausted, onExit, onUnauthorized }: {
  user: { user_id: number; username: string };
  dataset: string;
  task: Task;
  first: Active;
  model?: string;
  /** Nothing left. `held`: images of this task that other people have open. */
  onExhausted: (held?: number) => void;
  /** The user leaves; the lease is already released. */
  onExit: () => void;
  onUnauthorized: () => void;
}) {
  const [active, activeRef, setActive] = useLive<Active>(first);
  // One thing at a time: an action, a save, an undo or the way to the next image.
  const [busy, busyRef, setBusy] = useLive(false);
  const [lost, setLost] = useState(""); // why this image is no longer ours
  const [editing, setEditing] = useState<Editing | null>(null);
  const [view, setView] = useState<View>(0);
  const [names, setNames] = useState(false);
  const [selected, selectedRef, setSelected] = useLive<number | null>(null);
  const [hover, setHover] = useState<{ x: number; y: number; text: string } | null>(null);
  const [error, setError] = useState("");
  const [last, setLast] = useState(""); // what the user did last, next to Undo
  const [help, setHelp] = useState(false);
  const [stats, setStats] = useState<Stats | null>(null);
  const panRef = useRef<{ x: number; y: number } | null>(null);
  const statsRef = useRef(0);

  const { picture, retry: retryPicture } = useImage(imageUrl(dataset, active.stem));
  const { pred, retry: retryPred } = usePrediction(dataset, active, model);
  const hold = useLease(lost ? null : active.lease_id, () => {
    setLost("You no longer hold this image. Somebody else may have it now, or it was reviewed meanwhile.");
  });

  const { width: W, height: H } = active;
  const gt = useMemo(() => denormGT(active.instances, W, H), [active, W, H]);
  const scene = { gt, pred: pred.people, imgW: W, imgH: H };

  const canvas = useViewport(W, H, draw);
  function draw() {
    const ctx = canvas.begin();
    if (!ctx || !picture.img) return; // labels are never shown without their own picture
    const { t } = canvas.camera.current;
    ctx.drawImage(picture.img, t.tx, t.ty, W * t.scale, H * t.scale);
    drawOverlay(ctx, t, scene, view, selected === null ? null : { id: selected, k: -1 }, names);
  }
  useLayoutEffect(() => { canvas.fit(); }, [active, canvas]);

  const fetchStats = useCallback(async () => {
    const mine = ++statsRef.current;
    try {
      const s = await apiStats(dataset, task);
      if (mine === statsRef.current) setStats(s);
    } catch { /* the numbers are only a courtesy */ }
  }, [dataset, task]);
  useEffect(() => { void fetchStats(); }, [fetchStats]);

  // ── Talking to the server ───────────────────────────────────────────────

  async function run(work: () => Promise<void>, failed: (e: unknown) => void) {
    if (busyRef.current) return;
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) onUnauthorized();
      else failed(e);
    } finally {
      setBusy(false);
    }
  }

  function show(next: Active) {
    setActive(next);
    setEditing(null);
    setSelected(null);
    setHover(null);
    setLost("");
    setError("");
    panRef.current = null;
  }

  function goOn(next: Active | null, held?: number) {
    if (next) { show(next); void fetchStats(); return; }
    hold.forget();
    onExhausted(held);
  }

  /** Submits for `image`, the one the user was looking at when they decided. */
  function send(image: Active, action: Action, people?: EInstance[]) {
    return run(async () => {
      const r = await submit({
        dataset, stem: image.stem, task, user_id: user.user_id, action,
        ...(people && { instances: toSubmit(people) }),
      });
      setLast(`${DONE[action]} ${image.stem}`);
      goOn(r.next, r.held);
    }, (e) => {
      if (e instanceof ApiError && e.status === 409) setLost(explain(e));
      else setError(`${people ? "Save" : "Action"} failed: ${explain(e)}`);
    });
  }

  // False also for a second key press that arrives before the screen shows the next image.
  const settled = () => !busyRef.current && activeRef.current === active;
  const canAct = picture.status === "ready" && !busy && !lost;

  function act(action: "keep" | "drop" | "clear") {
    if (canAct && settled()) void send(active, action);
  }

  function openEditor() {
    if (!canAct || !settled() || !picture.img) return;
    setHover(null);
    setError("");
    setEditing({
      image: active, img: picture.img, gt, camera: canvas.camera.current,
      selected: selectedRef.current, showPred: view === 1 || view === 2,
    });
  }

  /** Takes no look at the picture: it is how a wrong key press is taken back, at once. */
  function undoLast() {
    if (lost) return;
    void run(async () => {
      const r = await undo({ dataset, task, user_id: user.user_id, lease_id: activeRef.current.lease_id });
      show(r);
      setLast(`Undone: ${DONE[r.undone].toLowerCase()} ${r.stem}`);
      void fetchStats();
    }, (e) => setError(`Undo failed: ${explain(e)}`));
  }

  /** Away from an image that is no longer ours. */
  function nextImage() {
    void run(async () => {
      const r = await lease(dataset, task, user.user_id);
      if (isLeased(r)) goOn(r);
      else goOn(null, r.held);
    }, (e) => setError(`No next image: ${explain(e)}`));
  }

  function exit() {
    void run(async () => {
      hold.forget();
      if (!lost) await release(active.lease_id).catch(() => {});
      onExit();
    }, () => {});
  }

  // ── Selection and view ──────────────────────────────────────────────────

  const turnView = (by: number) => setView((v) => ((v + by + VIEWS.length) % VIEWS.length) as View);

  function stepPerson(dir: 1 | -1) {
    if (gt.length === 0) return;
    const at = selectedRef.current;
    const next = at === null ? (dir > 0 ? 0 : gt.length - 1) : (at + dir + gt.length) % gt.length;
    setSelected(next);
    if (canvas.isZoomed()) canvas.zoomTo(gt[next].box!);
  }

  function zoomTo(i: number) {
    if (!gt[i]) return;
    setSelected(i);
    canvas.zoomTo(gt[i].box!);
  }

  useHotkeys([
    { key: "k", run: () => act("keep") },
    { key: "c", run: () => act("clear") },
    { key: "d", run: () => act("drop") },
    { key: "e", run: openEditor },
    { key: "u", run: undoLast },
    { key: "z", ctrl: true, run: undoLast },
    { key: "v", run: () => turnView(1) },
    { key: "ArrowRight", run: () => turnView(1) },
    { key: "ArrowLeft", run: () => turnView(-1) },
    { key: "h", run: () => setNames((n) => !n) },
    { key: "Tab", run: () => stepPerson(1) },
    { key: "Tab", shift: true, run: () => stepPerson(-1) },
    { key: "z", run: () => zoomTo(selectedRef.current ?? 0) },
    { key: "0", run: canvas.fit },
    { key: "?", run: () => setHelp(true) },
  ], !editing && !help);

  function onPointerDown(e: PointerEvent) {
    if (e.button > 1) return;
    panRef.current = { x: e.clientX, y: e.clientY };
    setHover(null);
    capture(e);
  }
  function onPointerMove(e: PointerEvent) {
    const from = panRef.current;
    if (from) {
      canvas.pan(e.clientX - from.x, e.clientY - from.y);
      panRef.current = { x: e.clientX, y: e.clientY };
      return;
    }
    const { x, y } = canvas.at(e);
    const seen = inView(scene, view);
    const people = view === 1 ? seen.pred : seen.gt;
    const hit = picture.img && nearestKpt(people, x, y, canvas.camera.current.t.scale);
    const v = hit && people[hit.id].kpts[hit.k].v;
    setHover(hit && v ? { x: e.clientX + 10, y: e.clientY - 10, text: `${KPT_FULL_NAMES[hit.k]}: ${VIS_NAMES[v]}` } : null);
  }
  const endPan = () => { panRef.current = null; };

  // ── Screen ──────────────────────────────────────────────────────────────

  const notices: Notice[] = [];
  if (lost) notices.push({ tone: "error", text: lost, action: { label: "Next image", run: nextImage, disabled: busy } });
  if (error) notices.push({ tone: "error", text: error });
  if (active.label_error) {
    notices.push({ tone: "warn", text: `Part of this label file cannot be read, and saving an edit removes it: ${active.label_error}` });
  }
  if (active.label_warning) {
    notices.push({ tone: "warn", text: `Training would skip this image: ${active.label_warning}` });
  }
  if (pred.status === "failed" && !editing) {
    notices.push({ tone: "warn", text: `Prediction failed: ${pred.error}`, action: { label: "Retry", run: retryPred } });
  }

  const pct = stats && stats.total > 0 ? (stats.done / stats.total) * 100 : 0;
  const predLabel = { off: "no model", loading: "PRED…", ready: `PRED(${pred.people.length})`, failed: "PRED failed" }[pred.status];

  return (
    <>
      <div className="review" {...(editing || help ? { inert: "" } : {})}>
        <div className="topbar">
          <ActionButton title="Give this image back and return to the setup" disabled={busy} onAct={exit}>← Exit</ActionButton>
          <span className="task-chip">{task}</span>
          <span className="stem" title={active.stem}>{active.stem}</span>
          {active.flag && (
            <span className="flag" title={"Why the model check put this image here. Score: 1 is the worst.\n"
              + "iou: overlap of the boxes, 1 is perfect. kd: distance of the points, 0 is perfect. "
              + "+1FP: the model sees one more person."}>
              flag {flagText(active.flag)}
            </span>
          )}
          <div className="progress-block">
            <span className="progress-label">
              {stats ? `${stats.done.toLocaleString()} / ${stats.total.toLocaleString()} reviewed` : "—"}
            </span>
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${pct}%` }} />
            </div>
          </div>
          <div className="view-control">
            {VIEWS.map((label, i) => (
              <button key={label} type="button" className={view === i ? "active" : ""} aria-pressed={view === i}
                      title={["The labels in the file", "What the model sees", "Labels and prediction together", "Only the picture"][i]}
                      onClick={() => setView(i as View)}>
                {label}
              </button>
            ))}
          </div>
          <span className="username">{user.username}</span>
        </div>

        <Notices items={editing ? [] : notices} />

        <div className="canvas-wrap">
          <canvas ref={canvas.canvasRef} aria-label="Image with its labels" onWheel={canvas.onWheel}
                  onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endPan}
                  onPointerCancel={endPan} onPointerLeave={() => setHover(null)}
                  onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); /* no autoscroll */ }} />
          {picture.status === "loading" && <div className="canvas-state" role="status">Loading the picture…</div>}
          {picture.status === "failed" && (
            <div className="canvas-state failed" role="alert">
              <p>This picture could not be loaded.</p>
              <ActionButton title="Load the picture again" onAct={retryPicture}>Retry</ActionButton>
            </div>
          )}
          {hover && !editing && <div className="popup" style={{ left: hover.x, top: hover.y }}>{hover.text}</div>}
        </div>

        <div className="sidebar">
          <div className="sidebar-header">
            <span>Labels</span>
            <span className="badge">{gt.length}</span>
          </div>
          {gt.length === 0 ? (
            <p className="empty-state">Nobody is labelled: a background image.</p>
          ) : (
            <InstanceList instances={active.instances} selected={selected} onSelect={setSelected} onZoom={zoomTo} />
          )}
        </div>

        <div className="actionbar">
          <ActionButton kind="keep" dot hotkey="K" title="The labels are right: approve them" disabled={!canAct} onAct={() => act("keep")}>Keep</ActionButton>
          <ActionButton kind="clear" dot hotkey="C" title="Nobody to label here: erase all labels, keep the image as background" disabled={!canAct} onAct={() => act("clear")}>Clear</ActionButton>
          <ActionButton kind="drop" dot hotkey="D" title="Unusable image: move it to the trash" disabled={!canAct} onAct={() => act("drop")}>Drop</ActionButton>
          <span className="action-divider" />
          <ActionButton hotkey="E" title="Correct points and boxes" disabled={!canAct} onAct={openEditor}>Edit</ActionButton>
          <ActionButton hotkey="U" title="Take back your last action and reopen that image" disabled={busy || Boolean(lost)} onAct={undoLast}>Undo</ActionButton>
          <span className="last" role="status" title={last}>{last}</span>
          <div className="spacer" />
          <span className={`pred-chip ${pred.status}`} title={pred.error || (model ? `Model: ${model}` : "Choose a model in the setup to see predictions")}>{predLabel}</span>
          <span className="hint">V view · Z zoom · Tab person · 0 full · H names</span>
          <button type="button" className="action-btn" title="All shortcuts" onClick={() => setHelp(true)}>Help<kbd>?</kbd></button>
        </div>
      </div>
      {editing && (
        <div className="editor-overlay">
          <PoseEditor key={editing.image.lease_id} stem={editing.image.stem} imgW={editing.image.width} imgH={editing.image.height}
            img={editing.img} gt0={editing.gt} pred={pred} onRetryPred={retryPred}
            camera={editing.camera} selected={editing.selected} showPred0={editing.showPred}
            notices={<Notices items={notices} />} frozen={busy || Boolean(lost)} saving={busy && !lost}
            onSave={(people) => void send(editing.image, "edit", people)}
            onCancel={() => { setEditing(null); setError(""); }} />
        </div>
      )}
      {help && <HelpSheet onClose={() => setHelp(false)} />}
    </>
  );
}
