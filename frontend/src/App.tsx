import { useEffect, useRef, useState } from "react";
import "./app.css";
import { ApiError, explain, isLeased, lease, undo, type Leased } from "./api";
import { DedupReview } from "./DedupReview";
import { Finished } from "./Finished";
import { Login } from "./Login";
import { ReviewView } from "./ReviewView";
import { SetupView } from "./SetupView";
import { Tools } from "./Tools";
import type { Task } from "./types";

type User = { user_id: number; username: string };
/** `model`: null until chosen, "" for a deliberate "no model". */
type Session = { user: User | null; dataset: string; model: string | null; task: Task | null };
type Screen =
  | { name: "setup" | "tools" | "dedup" }
  | { name: "review"; first: Leased }
  | { name: "finished"; held: number };

const KEY = "plt.session";

function restore(): Session {
  const empty: Session = { user: null, dataset: "", model: null, task: null };
  try {
    const saved = { ...empty, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") } as Session;
    if (typeof saved.user?.user_id !== "number") saved.user = null;
    return saved;
  } catch {
    return empty;                            // storage unavailable or corrupt
  }
}

export function App() {
  const [initial] = useState(restore);
  const [user, setUser] = useState(initial.user);
  const [dataset, setDataset] = useState(initial.dataset);
  const [model, setModel] = useState(initial.model);
  const [task, setTask] = useState(initial.task);
  const [screen, setScreen] = useState<Screen>({ name: "setup" });
  const [busy, setBusy] = useState<"" | "start" | "undo">("");
  const [message, setMessage] = useState("");
  const [loginNote, setLoginNote] = useState({ name: "", text: "" });
  // A ref, because a second click can come before the first one is rendered.
  const busyRef = useRef(false);

  useEffect(() => {
    try { localStorage.setItem(KEY, JSON.stringify({ user, dataset, model, task })); }
    catch { /* storage unavailable: the session just will not survive a reload */ }
  }, [user, dataset, model, task]);

  function go(next: Screen) { setMessage(""); setScreen(next); }

  function logout(text = "") {
    setLoginNote({ name: text && user ? user.username : "", text });
    setUser(null);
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
    if (!dataset || !task) return;
    void run("start", async () => {
      const r = await lease(dataset, task, user.user_id);
      return isLeased(r) ? { name: "review", first: r } : { name: "finished", held: r.held ?? 0 };
    }, (e) => `Could not start: ${explain(e)}`);
  };

  const undoLast = () => {
    if (!task) return;
    void run("undo", async () => (
      { name: "review", first: await undo({ dataset, task, user_id: user.user_id }) }
    ), (e) => e instanceof ApiError && e.status === 404
      ? "There is nothing to undo." : `Could not undo: ${explain(e)}`);
  };

  const toSetup = () => go({ name: "setup" });

  if (screen.name === "review" && task) {
    return <ReviewView user={user} dataset={dataset} task={task} first={screen.first} model={model ?? ""}
      onExhausted={(held?: number) => go({ name: "finished", held: held ?? 0 })}
      onExit={toSetup} onUnauthorized={onUnauthorized} />;
  }
  if (screen.name === "finished" && task) {
    return <Finished task={task} held={screen.held} busy={busy} message={message}
      onUndo={undoLast} onAgain={start} onSetup={toSetup} />;
  }
  if (screen.name === "tools") return <Tools dataset={dataset} model={model ?? ""} onBack={toSetup} />;
  if (screen.name === "dedup") {
    return <DedupReview dataset={dataset} user={user} onBack={toSetup} onUnauthorized={onUnauthorized} />;
  }
  return <SetupView user={user} dataset={dataset} model={model} task={task}
    starting={busy === "start"} message={message}
    onDataset={setDataset} onModel={setModel} onTask={setTask} onStart={start}
    onTools={() => go({ name: "tools" })} onDedup={() => go({ name: "dedup" })}
    onSwitchUser={() => logout()} />;
}
