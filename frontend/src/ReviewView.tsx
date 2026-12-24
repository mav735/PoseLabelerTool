import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { ActionButton } from "./ActionButton";
import {
  ApiError, explain, imageUrl, isLeased, lease, openImage, release, stats as apiStats, submit, type Leased,
} from "./api";
import { KPT_FULL_NAMES, VIS_NAMES } from "./constants";
import { toSubmit, type EInstance } from "./editor";
import { useHeld } from "./held";
import { HelpSheet } from "./HelpSheet";
import { pick, type Hit } from "./hits";
import { useHotkeys } from "./hotkeys";
import { useImage } from "./image";
import { InstanceList } from "./InstanceList";
import { useLease } from "./lease";
import { useLive } from "./live";
import { ModelPicker } from "./ModelPicker";
import { ModelPill } from "./ModelPill";
import { Notices, type Notice } from "./Notices";
import { PoseEditor } from "./PoseEditor";
import { NOT_READY, usePrediction } from "./prediction";
import { QuestionForm } from "./QuestionForm";
import { denormGT, drawModel, drawScene } from "./render";
import { compare, marksOf, markText, NOTHING, take, type Taken, type Wish } from "./suggest";
import type { Action, Question, Queue } from "./types";
import { useUndo } from "./undo";
import { capture, CLICK_SLOP, useViewport, type Camera } from "./viewport";

type Stats = Awaited<ReturnType<typeof apiStats>>;

/** What the editor was opened with. Saving uses this, not whatever is current by then. */
interface Editing {
  image: Leased;
  img: HTMLImageElement;
  gt: EInstance[];
  camera: Camera;
  selected: number | null;
  suggest: boolean;
  start: Taken | null;
}

const VIEWS = [
  { name: "Suggestions", title: "The labels, and where the model disagrees" },
  { name: "Labels", title: "Only the labels" },
  { name: "Picture", title: "Only the picture" },
];
const SUGGESTIONS = 0, PICTURE = 2;

const DONE: Record<Action, string> = {
  keep: "Kept", drop: "Dropped", clear: "Cleared", edit: "Saved", replace: "Replaced", unsure: "Set aside",
};

const asked = ({ user, text }: Question) =>
  text ? `${user} is not sure: ${text}` : `${user} is not sure about this image.`;

/** Where an image was opened by itself, and where its screen leads back to. */
export type Origin = "gallery" | "disputes";

export function ReviewView({ user, dataset, queue, origin = "gallery", first, model, onModel, onExhausted, onExit, onUnauthorized }: {
  user: { user_id: number; username: string };
  dataset: string;
  /** What to go through. Null: this one image was opened by itself. */
  queue: Queue | null;
  /** From where. Out of a dispute the image is there to be corrected, so the editor opens at once. */
  origin?: Origin;
  first: Leased;
  /** Null: not chosen yet. "": none, on purpose. */
  model: string | null;
  onModel: (model: string) => void;
  /** Nothing left. `held`: images of this queue that other people have open. `own`:
      nothing but the question that the user has just left to the others. */
  onExhausted: (held?: number, own?: boolean) => void;
  /** The user leaves; the lease is already released. `done`: what they did to the
      image that was opened by itself. `sure`: false if that may not have worked. */
  onExit: (done?: string, sure?: boolean) => void;
  onUnauthorized: () => void;
}) {
  const [active, activeRef, setActive] = useLive<Leased>(first);
  // One thing at a time: an action, a save, an undo or the way to the next image.
  const [busy, busyRef, setBusy] = useLive(false);
  const [lost, setLost] = useState(""); // why this image is no longer ours
  const [editing, setEditing] = useState<Editing | null>(null);
  const [asking, setAsking] = useState(false);
  const [view, setView] = useState(SUGGESTIONS);
  const [names, setNames] = useState(false);
  const [selected, selectedRef, setSelected] = useLive<number | null>(null);
  const [hover, setHover] = useState<{ x: number; y: number; text: string; take: boolean } | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState({ text: "", on: "" });
  const [last, setLast] = useState(""); // what the user did last, next to Undo
  const [help, setHelp] = useState(false);
  const [stats, setStats] = useState<Stats | null>(null);
  const pressRef = useRef<{ x: number; y: number; moved: boolean; hit: Hit | null } | null>(null);
  const statsRef = useRef(0);
  const unanswered = useRef<{ image: Leased; action: Action } | null>(null); // a submit that may have worked
  const peek = useHeld("m");
  const takeBack = useUndo(active);

  const { picture, retry: retryPicture, ahead: pictureAhead } = useImage(imageUrl(dataset, active.stem));
  const { pred, retry: retryPred, ahead: predAhead } = usePrediction(dataset, active, model);
  const hold = useLease(lost ? null : active.lease_id, () => {
    setLost("You no longer hold this image. Somebody else may have it now, or it was reviewed meanwhile.");
  });

  // What comes next is what the server says then. This only saves the waiting when it is this one.
  useEffect(() => {
    const next = active.ahead;
    if (!next) return;
    if (picture.status === "ready") pictureAhead(imageUrl(dataset, next.stem));
    if (pred.status === "ready") predAhead(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, model, picture.status, pred.status]);

  const { width: W, height: H } = active;
  const gt = useMemo(() => denormGT(active.instances, W, H), [active, W, H]);
  const found = useMemo(() => pred.status === "ready" ? compare(gt, pred.people, gt) : null,
    [gt, pred.status, pred.people]);
  const suggestions = view === SUGGESTIONS ? found : null; // those on the picture

  const canvas = useViewport(W, H, draw);
  function draw() {
    const ctx = canvas.begin();
    if (!ctx || !picture.img) return; // labels are never shown without their own picture
    const { t } = canvas.camera.current;
    ctx.drawImage(picture.img, t.tx, t.ty, W * t.scale, H * t.scale);
    if (peek.held) drawModel(ctx, t, pred.people, names);
    else if (view !== PICTURE) {
      drawScene(ctx, t, { people: gt, suggestions, sel: selected === null ? null : { id: selected, k: -1 }, names });
    }
  }
  useLayoutEffect(() => { canvas.fit(); }, [active, canvas]);

  const task = queue?.task;
  const fetchStats = useCallback(async () => {
    if (!task) return;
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

  function show(next: Leased) {
    setActive(next);
    setEditing(null);
    setAsking(false);
    setSelected(null);
    setHover(null);
    setLost("");
    setError("");
    pressRef.current = null;
  }

  function goOn(next: Leased | null, held?: number) {
    if (next) { show(next); void fetchStats(); return; }
    hold.forget();
    onExhausted(held);
  }

  /** Submits for `image`, the one the user was looking at when they decided. */
  function send(image: Leased, action: Action, more: { people?: EInstance[]; comment?: string } = {}) {
    return run(async () => {
      const { people, comment } = more;
      const r = await submit({
        dataset, stem: image.stem, ...queue, user_id: user.user_id, action, version: image.version,
        ...(people && { instances: toSubmit(people) }), ...(comment && { comment }),
      });
      const done = `${DONE[action]} ${image.stem}`;
      if (!queue) { hold.forget(); onExit(done); return; }
      setLast(done);
      if (action === "unsure" && r.next?.stem === image.stem) {
        release(r.next.lease_id).catch(() => {});
        hold.forget();
        onExhausted(0, true);
        return;
      }
      goOn(r.next, r.held);
    }, (e) => {
      const status = e instanceof ApiError ? e.status : null, before = unanswered.current;
      if (status === 0) unanswered.current = { image, action };
      if (status === 409 && !queue && before?.image === image) {
        onExit(`Probably ${DONE[before.action].toLowerCase()}: ${image.stem}. The answer got lost.`, false);
      } else if (status === 409) setLost(explain(e));
      else setError(`${more.people ? "Save" : "Action"} failed: ${explain(e)}`);
    });
  }

  // False also for a second key press that arrives before the screen shows the next image.
  const settled = () => !busyRef.current && activeRef.current === active;
  const canAct = picture.status === "ready" && !busy && !lost;

  function act(action: "keep" | "drop" | "clear") {
    if (canAct && settled()) void send(active, action);
  }

  function ask() {
    if (!canAct || !settled()) return;
    setHover(null);
    setAsking(true);
  }

  /** `start`: a change to begin with, as the first step that can be undone. */
  function openEditor(start: Taken | null = null) {
    if (!canAct || !settled() || !picture.img) return;
    setHover(null);
    setError("");
    setAsking(false);
    setEditing({
      image: active, img: picture.img, gt, camera: canvas.camera.current, start,
      selected: start ? start.sel?.id ?? null : selectedRef.current, suggest: view === SUGGESTIONS,
    });
  }

  const toEditor = useRef(!queue && origin === "disputes");
  useEffect(() => {
    if (!toEditor.current || picture.status !== "ready") return;
    toEditor.current = false;
    openEditor();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picture.status]);

  // A note is about this image and this state of the model, and goes with them.
  const noteOn = `${active.lease_id} ${pred.status} ${model}`;

  /** Nothing is written here: the editor opens with the suggestion taken, and Enter saves it. */
  function takeIt(wish: Wish) {
    if (!canAct || !settled()) return;
    const at = selectedRef.current;
    const taken = found && take({ people: gt, add: null }, found, wish, at, W, H);
    if (!taken) {
      setNote({ on: noteOn, text: pred.status === "ready" ? NOTHING : NOT_READY[pred.status] });
      return;
    }
    if (typeof wish === "string" && (at === null || taken.sel?.id !== at)) canvas.follow(boxOf(taken));
    openEditor(taken);
  }
  /** Takes no look at the picture: it is how a wrong key press is taken back, at once. */
  function undoLast() {
    if (lost || !queue) return;
    void run(async () => {
      const r = await takeBack(dataset, queue, user.user_id, activeRef.current.lease_id);
      show(r);
      if (r.undone) setLast(`Undone: ${DONE[r.undone].toLowerCase()} ${r.stem}`);
      else {
        setLast("");
        setError("The answer to the undo got lost. This is the image that is open now.");
      }
      void fetchStats();
    }, (e) => setError(`Undo failed: ${explain(e)}`));
  }

  /** Away from an image that is no longer ours, or that is not what it was. If it is
      still ours, or was opened by itself, this is the same image as it is now. */
  function nextImage() {
    void run(async () => {
      const r = queue ? await lease(dataset, queue, user.user_id) : await openImage(dataset, active.stem, user.user_id);
      if (isLeased(r)) goOn(r);
      else goOn(null, r.held);
    }, (e) => setError(`${queue ? "No next image" : "Could not open it"}: ${explain(e)}`));
  }

  function exit() {
    void run(async () => {
      hold.forget();
      if (!lost) await release(active.lease_id).catch(() => {});
      onExit();
    }, () => {});
  }

  // ── Selection and view ──────────────────────────────────────────────────

  const turnView = (by: number) => setView((v) => (v + by + VIEWS.length) % VIEWS.length);
  const everybody = [...gt, ...(suggestions?.extra ?? [])];

  function stepPerson(dir: 1 | -1) {
    if (everybody.length === 0) return;
    const at = everybody.findIndex((i) => i.id === selectedRef.current);
    const next = everybody[at < 0 ? (dir > 0 ? 0 : everybody.length - 1) : (at + dir + everybody.length) % everybody.length];
    setSelected(next.id);
    canvas.follow(next.box);
  }

  function zoomTo(id: number | null) {
    const inst = [...gt, ...(found?.extra ?? [])].find((i) => i.id === id) ?? gt[0];
    if (!inst?.box) return;
    setSelected(inst.id);
    canvas.zoomTo(inst.box);
  }

  useHotkeys([
    { key: "k", run: () => act("keep") },
    { key: "c", run: () => act("clear") },
    { key: "d", run: () => act("drop") },
    { key: "e", run: () => openEditor() },
    { key: "p", run: () => takeIt("next") },
    { key: "p", shift: true, run: () => takeIt("all") },
    { key: "q", run: ask },
    { key: "u", run: undoLast },
    { key: "z", ctrl: true, run: undoLast },
    { key: "m", run: peek.press },
    { key: "v", run: () => turnView(1) },
    { key: "ArrowRight", run: () => turnView(1) },
    { key: "ArrowLeft", run: () => turnView(-1) },
    { key: "h", run: () => setNames((n) => !n) },
    { key: "Tab", run: () => stepPerson(1) },
    { key: "Tab", shift: true, run: () => stepPerson(-1) },
    { key: "z", run: () => zoomTo(selectedRef.current) },
    { key: "0", run: canvas.fit },
    { key: "?", run: () => setHelp(true) },
    // Away from a queue only by the button: Escape is pressed too easily there.
    ...(queue ? [] : [{ key: "Escape", run: exit }]),
  ], !editing && !help && !asking);

  // ── Pointer ─────────────────────────────────────────────────────────────

  /** What is under the cursor, of what can be seen now. */
  function under(e: PointerEvent): Hit | null {
    if (!picture.img || (view === PICTURE && !peek.held)) return null;
    const { x, y } = canvas.at(e), { scale } = canvas.camera.current.t;
    if (peek.held) return pick(pred.people, null, x, y, scale, [], false);
    return pick(gt, null, x, y, scale, suggestions ? marksOf(suggestions, gt) : [], false);
  }

  function onPointerDown(e: PointerEvent) {
    if (e.button > 1) return;
    pressRef.current = { x: e.clientX, y: e.clientY, moved: false, hit: e.button === 0 ? under(e) : null };
    setHover(null);
    capture(e);
  }
  function onPointerMove(e: PointerEvent) {
    const press = pressRef.current;
    if (press) {
      if (!press.moved && Math.hypot(e.clientX - press.x, e.clientY - press.y) < CLICK_SLOP) return;
      canvas.pan(e.clientX - press.x, e.clientY - press.y);
      pressRef.current = { x: e.clientX, y: e.clientY, moved: true, hit: null };
      return;
    }
    const hit = under(e);
    if (!hit || hit.kind === "side") { setHover(null); return; }
    const inst = (peek.held ? pred.people : gt).find((i) => i.id === hit.id);
    setHover({
      x: e.clientX + 10, y: e.clientY - 10, take: hit.kind === "mark",
      text: hit.kind === "mark" ? markText(hit) : `${KPT_FULL_NAMES[hit.k]}: ${VIS_NAMES[inst!.kpts[hit.k].v]}`,
    });
  }
  function onPointerUp() {
    const hit = pressRef.current?.hit;
    pressRef.current = null;
    if (hit?.kind === "mark") takeIt({ id: hit.id, k: hit.k });
  }

  // ── Screen ──────────────────────────────────────────────────────────────

  const notices: Notice[] = [];
  if (lost) {
    notices.push({ tone: "error", text: lost, action: { label: queue ? "Next image" : "Open it again", run: nextImage, disabled: busy } });
  }
  if (error) notices.push({ tone: "error", text: error });
  if (active.question) notices.push({ tone: "warn", text: asked(active.question) });
  if (active.label_error) {
    notices.push({ tone: "warn", text: `Part of this label file cannot be read, and saving an edit removes it: ${active.label_error}` });
  }
  if (active.label_warning) {
    notices.push({ tone: "warn", text: `Training would skip this image: ${active.label_warning}` });
  }

  const chips = (active.prelabeled || active.flag) && (
    <div className="chips">
      {active.prelabeled && <span className="mark-chip">Labelled by a model, not checked</span>}
      {active.flag && (
        <span className="mark-chip" title={active.flag.reason}>
          Disputed{active.flag.score === null ? "" : ` ${active.flag.score.toFixed(2)}`}
        </span>
      )}
    </div>
  );
  const pct = stats && stats.total > 0 ? (stats.done / stats.total) * 100 : 0;

  return (
    <>
      <div className="review" {...(editing || help ? { inert: "" } : {})}>
        <div className="topbar">
          <ActionButton title={`Give this image back and return to the ${queue ? "setup" : `${origin} (Esc)`}`} disabled={busy} onAct={exit}>
            {queue ? "← Exit" : origin === "gallery" ? "← Gallery" : "← Disputes"}
          </ActionButton>
          <span className="stem" title={active.stem}>{active.stem}</span>
          {note.on === noteOn && <span className="note" role="status">{note.text}</span>}
          {queue ? (
            <div className="progress-block">
              <span className="progress-label">
                {!stats ? "—" : task === "unsure" ? `${stats.unsure.toLocaleString("en")} with a question`
                  : `${stats.done.toLocaleString("en")} / ${stats.total.toLocaleString("en")} reviewed`}
              </span>
              {task !== "unsure" && (
                <div className="progress-track"><div className="progress-fill" style={{ width: `${pct}%` }} /></div>
              )}
            </div>
          ) : <div className="spacer" />}
          <div className="view-control">
            {VIEWS.map(({ name, title }, i) => (
              <button key={name} type="button" className={view === i ? "active" : ""} aria-pressed={view === i}
                      title={title} onClick={() => setView(i)}>{name}</button>
            ))}
          </div>
          <ModelPicker model={model} onModel={onModel} none="Suggestions off" label="The model that makes the suggestions" />
          <span className="username">{user.username}</span>
        </div>

        <Notices items={editing ? [] : notices} />

        <div className="canvas-wrap">
          <canvas ref={canvas.canvasRef} aria-label="Image with its labels" onWheel={canvas.onWheel}
                  style={{ cursor: hover?.take ? "pointer" : "default" }}
                  onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}
                  onPointerCancel={() => { pressRef.current = null; }} onPointerLeave={() => setHover(null)}
                  onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); /* no autoscroll */ }} />
          {picture.status === "loading" && <div className="canvas-state" role="status">Loading the picture…</div>}
          {picture.status === "failed" && (
            <div className="canvas-state failed" role="alert">
              <p>This picture could not be loaded.</p>
              <ActionButton title="Load the picture again" onAct={retryPicture}>Retry</ActionButton>
            </div>
          )}
          {peek.held && <ModelPill pred={pred} />}
          {asking && !lost && (
            <QuestionForm busy={busy} onSend={(comment) => void send(active, "unsure", { comment })} onClose={() => setAsking(false)} />
          )}
          {hover && !editing && <div className="popup" style={{ left: hover.x, top: hover.y }}>{hover.text}</div>}
        </div>

        <div className="sidebar">
          <div className="side-head"><span>Labels <span className="mono">{gt.length}</span></span></div>
          {chips}
          <InstanceList people={gt} pred={pred} suggestions={found} selected={selected}
            onSelect={(id) => setSelected(selectedRef.current === id ? null : id)} onZoom={zoomTo}
            onTake={(id) => takeIt({ id, k: -1 })} onTakeAll={() => takeIt("all")} onRetry={retryPred}
            empty="Nobody is labelled: a background image." />
        </div>

        <div className="actionbar">
          <ActionButton kind="keep" dot hotkey="K" title="The labels are right: approve them" disabled={!canAct} onAct={() => act("keep")}>Keep</ActionButton>
          <ActionButton kind="clear" dot hotkey="C" title="Nobody to label here: erase all labels, keep the image as background" disabled={!canAct} onAct={() => act("clear")}>Clear</ActionButton>
          <ActionButton kind="drop" dot hotkey="D" title="Unusable image: move it to the trash" disabled={!canAct} onAct={() => act("drop")}>Drop</ActionButton>
          <span className="action-divider" />
          <ActionButton hotkey="E" title="Correct points and boxes" disabled={!canAct} onAct={() => openEditor()}>Edit</ActionButton>
          <ActionButton hotkey="Q" title="Leave this image to the others, with a question" disabled={!canAct} onAct={ask}>Not sure</ActionButton>
          {queue && <ActionButton hotkey="U" title="Take back your last action and reopen that image" disabled={busy || Boolean(lost)} onAct={undoLast}>Undo</ActionButton>}
          <span className="last" role="status" title={last}>{last}</span>
          <div className="spacer" />
          <span className="hint">P take · hold M model · V view · Z zoom · Tab person · 0 full</span>
          <button type="button" className="action-btn" title="All shortcuts" onClick={() => setHelp(true)}>Help<kbd>?</kbd></button>
        </div>
      </div>
      {editing && (
        <div className="editor-overlay">
          <PoseEditor key={editing.image.lease_id} stem={editing.image.stem} imgW={editing.image.width} imgH={editing.image.height}
            img={editing.img} gt0={editing.gt} pred={pred} onRetryPred={retryPred} model={model} onModel={onModel}
            camera={editing.camera} selected={editing.selected} suggest0={editing.suggest} start={editing.start}
            about={chips} notices={<Notices items={notices} />} frozen={busy || Boolean(lost)} saving={busy && !lost}
            onSave={(people) => void send(editing.image, "edit", { people })}
            onCancel={() => { setEditing(null); setError(""); }} />
        </div>
      )}
      {help && <HelpSheet onClose={() => setHelp(false)} />}
    </>
  );
}

const boxOf = ({ doc, sel }: Taken) => doc.people.find((i) => i.id === sel?.id)?.box ?? null;
