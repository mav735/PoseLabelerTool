import { useCallback, useEffect, useRef, useState } from "react";
import { explain, listDatasets, listModels } from "./api";
import { DatasetStep, notReady } from "./DatasetStep";
import { human } from "./format";
import { useJobs, useSlow } from "./hooks";
import { ModelStep, type Model } from "./ModelStep";
import { Problem } from "./Problem";
import { TaskStep, taskLabel } from "./TaskStep";
import type { DatasetInfo, Task } from "./types";

type Step = 1 | 2 | 3;

export function SetupView({ user, dataset, model, task, starting = false, message = "",
                            onDataset, onModel, onTask, onStart, onTools, onDedup, onSwitchUser }: {
  user: { user_id: number; username: string };
  /** `model`: null until chosen, "" for a deliberate "no model". */
  dataset: string; model: string | null; task: Task | null;
  /** Waiting for the first image. */
  starting?: boolean; message?: string;
  onDataset: (d: string) => void; onModel: (m: string | null) => void;
  onTask: (t: Task) => void; onStart: () => void;
  onTools: () => void; onDedup: () => void; onSwitchUser: () => void;
}) {
  const [open, setOpen] = useState<Step>(dataset ? 3 : 1);
  const [rows, setRows] = useState<DatasetInfo[] | null>(null);
  const [rowsError, setRowsError] = useState("");
  const [models, setModels] = useState<Model[] | null>(null);
  const [modelsError, setModelsError] = useState("");
  const [lostModel, setLostModel] = useState("");
  const slow = useSlow(starting);
  const saved = useRef({ dataset, model });
  saved.current = { dataset, model };

  const loadRows = useCallback(async () => {
    try {
      const got = await listDatasets();
      setRows(got);
      setRowsError("");
      if (!got.some((r) => r.name === saved.current.dataset && r.ready)) setOpen(1);
    } catch (e) {
      setRowsError(`Could not load the datasets: ${explain(e)}`);
    }
  }, []);

  const loadModels = useCallback(async () => {
    setModelsError("");
    try {
      const got = await listModels();
      setModels(got);
      const m = saved.current.model;
      if (m && !got.some((x) => x.path === m)) { setLostModel(m); onModel(null); }
    } catch (e) {
      setModelsError(`Could not load the models: ${explain(e)}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { void loadRows(); void loadModels(); }, [loadRows, loadModels]);

  // What a resolve did, which nothing else on the screen would tell.
  const [report, setReport] = useState({ name: "", text: "" });
  const { jobs, stale, refresh: refreshJobs } = useJobs((j) => {
    if (j.type === "resolve") setReport({ name: j.dataset, text: j.status === "done" ? j.message ?? "" : "" });
    void loadRows();
  });

  const current = rows?.find((r) => r.name === dataset);
  const ready = Boolean(current?.ready);
  // A list that failed to load has its message and Retry in step 1.
  const shown: Step = rows === null && rowsError ? 1 : open;

  let note = "";
  if (dataset && rows && !current) note = `${dataset} is no longer on the server. Choose another dataset.`;
  else if (current && !ready) note = `${dataset} cannot be opened: ${notReady(current).toLowerCase()}.`;

  function header(n: Step, label: string, summary: string, done: boolean, locked: boolean) {
    const isOpen = shown === n;
    return (
      <button className="step-head" data-testid={`step-${label.toLowerCase()}`}
              aria-expanded={isOpen} disabled={locked || starting} onClick={() => setOpen(n)}>
        <span className="step-mark" aria-hidden="true">{done ? "✓" : isOpen ? "▼" : "▸"}</span>
        <b>{n} · {label}</b>
        {!isOpen && <span className="step-summary">{summary}</span>}
      </button>
    );
  }

  return (
    <div className="panel-wrap top">
      <div className="panel wide setup">
        <div className="panel-head">
          <h2>Hi {user.username}</h2>
          <button className="btn small" disabled={starting} onClick={onSwitchUser}>Switch user</button>
        </div>

        {/* A dataset that is not on disk has no size worth showing: "0 B" would mislead. */}
        {header(1, "Dataset", ready && current ? `${dataset} · ${human(current.size_bytes)}` : dataset, ready, false)}
        {shown === 1 && (
          <DatasetStep dataset={dataset} rows={rows} error={rowsError} note={note}
            jobs={jobs} stale={stale} report={report} onRetry={() => { setRowsError(""); void loadRows(); }}
            onChanged={async () => { await Promise.all([loadRows(), refreshJobs()]); }}
            onDataset={(d) => { onDataset(d); setOpen(2); }} />
        )}

        {header(2, "Model", !ready ? "" : model === null ? "optional" : model || "no model",
                ready && model !== null, !ready)}
        {lostModel && model === null && (
          <p className="info" role="status">{lostModel} is no longer on the server, so no model is chosen.</p>
        )}
        {shown === 2 && ready && (
          <ModelStep model={model} models={models} error={modelsError} onRetry={() => void loadModels()}
            onModel={(m) => { onModel(m); setOpen(3); }} />
        )}

        {header(3, "Task", ready && task ? taskLabel(task) : "", ready && task !== null, !ready)}
        {shown === 3 && ready && <TaskStep dataset={dataset} task={task} disabled={starting} onTask={onTask} />}
        {shown === 3 && rows === null && <p className="muted step-body" role="status">Checking {dataset}…</p>}

        <button className="primary" disabled={!ready || task === null || starting} onClick={onStart}>
          {starting ? "Starting…" : "Start reviewing"}
        </button>
        {slow && (
          <p className="muted" role="status">
            Still working. A dataset that is opened for the first time gets scanned, which can take a minute.
          </p>
        )}
        {message && <Problem text={message} />}

        <div className="setup-foot">
          <button className="btn" disabled={!ready || starting} onClick={onTools}>Tools</button>
          <button className="btn" disabled={!ready || starting} onClick={onDedup}>Dedup</button>
          <p className="muted">
            {ready ? "Tools: find bad labels and duplicates, restore deleted images. Dedup: go through the duplicates."
              : "Choose a dataset to use Tools and Dedup."}
          </p>
        </div>
      </div>
    </div>
  );
}
