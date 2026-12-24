import { useEffect, useRef, useState } from "react";
import "./app.css";
import { ApiError, explain, isLeased, lease, type Leased } from "./api";
import { DedupReview } from "./DedupReview";
import { Finished, undoProblem } from "./Finished";
import { Gallery, GALLERY_START } from "./Gallery";
import { Login } from "./Login";
import { Quality } from "./Quality";
import { ReviewView, type Origin } from "./ReviewView";
import { Settle, SETTLE_START } from "./Settle";
import { SetupView } from "./SetupView";
import { Tools } from "./Tools";
import type { Queue } from "./types";
import { useUndo } from "./undo";

type User = { user_id: number; username: string };
/** `model`: null until chosen, "" for a deliberate "no model". */
type Session = { user: User | null; dataset: string; model: string | null; queue: Queue };
type Screen =
  | { name: "setup" | "tools" | "dedup" | "quality" | "disputes" }
  /** `queue` null: one image, opened from `origin`. */
  | { name: "review"; first: Leased; queue: Queue | null; origin?: Origin }
  /** `done`: what was just done to the image that was open; `sure`: whether it worked. */
  | { name: "gallery"; done?: string; sure?: boolean }
  /** `own`: all that is left is the user's own question. */
  | { name: "finished"; held: number; own?: boolean };

const KEY = "plt.session";

/** Older sessions have a `task` instead, where "bad" stood for the disputed images. */
function readQueue({ queue, task = queue?.task }: { queue?: Partial<Queue> | null; task?: string }): Queue {
  return {
    task: task === "model" || task === "unsure" ? task : "all",
    order: task === "bad" || queue?.order === "disputed" ? "disputed" : "name",
  };
}

function restore(): Session {
  const empty = { user: null, dataset: "", model: null, queue: readQueue({}) };
  try {
    const { task, ...saved } = { ...empty, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") };
    if (typeof saved.user?.user_id !== "number") saved.user = null;
    return { ...saved, queue: readQueue({ queue: saved.queue, task }) };
  } catch {
    return empty;                            // storage unavailable or corrupt
  }
}

export function App() {
  const [initial] = useState(restore);
  const [user, setUser] = useState(initial.user);
  const [dataset, setDataset] = useState(initial.dataset);
  const [model, setModel] = useState(initial.model);
  const [queue, setQueue] = useState(initial.queue);
  const [place, setPlace] = useState(GALLERY_START);
  const [dispute, setDispute] = useState(SETTLE_START);
  const [screen, setScreen] = useState<Screen>({ name: "setup" });
  const [busy, setBusy] = useState<"" | "start" | "undo">("");
  const [message, setMessage] = useState("");
  const [loginNote, setLoginNote] = useState({ name: "", text: "" });
  // A ref, because a second click can come before the first one is rendered.
  const busyRef = useRef(false);
  const takeBack = useUndo(screen);

  useEffect(() => {
    try { localStorage.setItem(KEY, JSON.stringify({ user, dataset, model, queue })); }
    catch { /* storage unavailable: the session just will not survive a reload */ }
  }, [user, dataset, model, queue]);

  function go(next: Screen) { setMessage(""); setScreen(next); }

  function logout(text = "") {
    setLoginNote({ name: text && user ? user.username : "", text });
    setUser(null);
    setPlace(GALLERY_START);
    go({ name: "setup" });
  }

  const onUnauthorized = () =>
    logout("The server does not know this user any more. Please log in again.");

  async function run(what: "start" | "undo", job: () => Promise<Screen>, failed: (e: unknown) => string) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(what);
    setMessage("");
    try {
      go(await job());
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) onUnauthorized();
      else setMessage(failed(e));
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }

  if (!user) {
    return <Login name={loginNote.name} note={loginNote.text}
                  onLogin={(u) => { setLoginNote({ name: "", text: "" }); setUser(u); }} />;
  }

  const start = () => {
    if (!dataset) return;
    void run("start", async () => {
      const r = await lease(dataset, queue, user.user_id);
      return isLeased(r) ? { name: "review", first: r, queue } : { name: "finished", held: r.held ?? 0 };
    }, (e) => `Could not start: ${explain(e)}`);
  };

  const undoLast = () => {
    void run("undo", async () => (
      { name: "review", first: await takeBack(dataset, queue, user.user_id), queue }
    ), undoProblem);
  };

  const toSetup = () => go({ name: "setup" });

  /** `done`: what was just done to an image that was opened by itself. */
  function leave(origin: Origin, done?: string, sure = true) {
    if (origin === "gallery") { go({ name: "gallery", done, sure }); return; }
    if (done) setDispute((all) => ({ ...all, last: done, undo: sure ? all.undo + 1 : 0 }));
    go({ name: "disputes" });
  }

  if (screen.name === "review") {
    const { origin = "gallery" } = screen;
    return <ReviewView user={user} dataset={dataset} queue={screen.queue} origin={origin} first={screen.first}
      model={model} onModel={setModel}
      onExhausted={(held?: number, own?: boolean) => go({ name: "finished", held: held ?? 0, own })}
      onExit={(done?: string, sure?: boolean) => screen.queue ? toSetup() : leave(origin, done, sure)}
      onUnauthorized={onUnauthorized} />;
  }
  if (screen.name === "gallery") {
    return <Gallery user={user} dataset={dataset} done={screen.done} sure={screen.sure} place={place}
      onPlace={(next) => setPlace((all) => ({ ...all, ...next }))}
      onReview={(first) => go({ name: "review", first, queue: null })}
      onBack={toSetup} onUnauthorized={onUnauthorized} />;
  }
  if (screen.name === "quality") {
    return <Quality dataset={dataset} onBack={toSetup}
      onSettle={() => { setDispute(SETTLE_START); go({ name: "disputes" }); }} />;
  }
  if (screen.name === "disputes") {
    return <Settle user={user} dataset={dataset} place={dispute}
      onPlace={(next) => setDispute((all) => ({ ...all, ...next }))}
      onReview={(first) => go({ name: "review", first, queue: null, origin: "disputes" })}
      onBack={() => go({ name: "quality" })} onUnauthorized={onUnauthorized} />;
  }
  if (screen.name === "finished") {
    return <Finished task={queue.task} held={screen.held} own={screen.own} busy={busy} message={message}
      onUndo={undoLast} onAgain={start} onSetup={toSetup} />;
  }
  if (screen.name === "tools") return <Tools dataset={dataset} onBack={toSetup} />;
  if (screen.name === "dedup") {
    return <DedupReview dataset={dataset} user={user} onBack={toSetup} onUnauthorized={onUnauthorized} />;
  }
  return <SetupView user={user} dataset={dataset} model={model} queue={queue}
    starting={busy === "start"} message={message}
    onDataset={(d) => { setDataset(d); if (d !== dataset) setPlace(GALLERY_START); }}
    onModel={setModel} onQueue={setQueue} onStart={start}
    onGallery={() => go({ name: "gallery" })} onTools={() => go({ name: "tools" })} onDedup={() => go({ name: "dedup" })}
    onQuality={() => go({ name: "quality" })}
    onSwitchUser={() => logout()} />;
}
