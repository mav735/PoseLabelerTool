import { ApiError, explain } from "./api";
import { useHotkeys } from "./hotkeys";
import { Problem } from "./Problem";
import { taskLabel } from "./QueueStep";
import type { Task } from "./types";

export function undoProblem(e: unknown): string {
  return e instanceof ApiError && e.status === 404 ? "There is nothing to undo." : `Could not undo: ${explain(e)}`;
}

/** The queue is empty for this user. Not a failure, so it does not look like one. */
export function Finished({ task, held, own = false, busy, message, onUndo, onAgain, onSetup }: {
  task: Task;
  /** Images of this task that other people have open right now. */
  held: number;
  /** The one that is left is the user's own question. */
  own?: boolean;
  busy: "" | "start" | "undo"; message: string;
  onUndo: () => void; onAgain: () => void; onSetup: () => void;
}) {
  useHotkeys([{ key: "u", run: onUndo }, { key: "z", ctrl: true, run: onUndo }], !busy);
  return (
    <div className="panel-wrap">
      <div className="panel">
        <h2>{held ? "Nothing free right now" : "All done"}</h2>
        <p role="status">
          {held
            ? `Every image left in “${taskLabel(task)}” is open on someone else's screen (${held.toLocaleString("en")} now). `
              + "An image comes back here if they leave it unfinished."
            : own ? "No other question is waiting. Yours stays there for the others."
            : `There are no images left in “${taskLabel(task)}”.`}
        </p>
        {held > 0 && (
          <button className="primary" disabled={!!busy} onClick={onAgain}>
            {busy === "start" ? "Checking…" : "Check again"}
          </button>
        )}
        <button className="btn" disabled={!!busy} onClick={onUndo}>
          {busy === "undo" ? "Undoing…" : <>Undo last action <kbd>U</kbd></>}
        </button>
        <button className={held ? "btn" : "primary"} disabled={!!busy} onClick={onSetup}>Back to setup</button>
        {message && <Problem text={message} />}
      </div>
    </div>
  );
}
