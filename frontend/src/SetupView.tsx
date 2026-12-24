import { useCallback, useEffect, useRef, useState } from "react";
import { explain, listDatasets } from "./api";
import { DatasetStep, notReady } from "./DatasetStep";
import { human } from "./format";
import { useJobs, useSlow } from "./hooks";
import { Problem } from "./Problem";
import { queueLabel, QueueStep } from "./QueueStep";
import type { DatasetInfo, Queue } from "./types";

type Step = 1 | 2;

export function SetupView({ user, dataset, model, queue, starting = false, message = "",
                            onDataset, onModel, onQueue, onStart, onGallery, onTools, onDedup, onQuality, onSwitchUser }: {
  user: { user_id: number; username: string };
  dataset: string; model: string | null; queue: Queue;
  /** Waiting for the first image. */
  starting?: boolean; message?: string;
  onDataset: (d: string) => void; onModel: (m: string) => void;
  onQueue: (q: Queue) => void; onStart: () => void;
  onGallery: () => void; onTools: () => void; onDedup: () => void; onQuality: () => void; onSwitchUser: () => void;
}) {
  const [open, setOpen] = useState<Step>(dataset ? 2 : 1);
  const [rows, setRows] = useState<DatasetInfo[] | null>(null);
  const [rowsError, setRowsError] = useState("");
  const slow = useSlow(starting);
  const saved = useRef(dataset);
  saved.current = dataset;

  const loadRows = useCallback(async () => {
    try {
      const got = await listDatasets();
      setRows(got);
      setRowsError("");
      if (!got.some((r) => r.name === saved.current && r.ready)) setOpen(1);
    } catch (e) {
      setRowsError(`Could not load the datasets: ${explain(e)}`);
    }
  }, []);

  useEffect(() => { void loadRows(); }, [loadRows]);

  // What a resolve did, which nothing else on the screen would tell.
  const [report, setReport] = useState({ name: "", text: "" });
  const [passes, setPasses] = useState(0);
  const jobs = useJobs((j) => {
    if (j.type === "oracle") setPasses((n) => n + 1);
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
            jobs={jobs.jobs} stale={jobs.stale} report={report} onRetry={() => { setRowsError(""); void loadRows(); }}
            onChanged={async () => { await Promise.all([loadRows(), jobs.refresh()]); }}
            onDataset={(d) => { onDataset(d); setOpen(2); }} />
        )}

        {header(2, "Queue", ready ? queueLabel(queue) : "", ready, !ready)}
        {shown === 2 && ready && (
          <QueueStep key={dataset} dataset={dataset} queue={queue} onQueue={onQueue} model={model} onModel={onModel}
            jobs={jobs} passes={passes} disabled={starting} />
        )}
        {shown === 2 && rows === null && <p className="muted step-body" role="status">Checking {dataset}…</p>}

        <button className="primary" disabled={!ready || starting} onClick={onStart}>
          {starting ? "Starting…" : "Start reviewing"}
        </button>
        {slow && (
          <p className="muted" role="status">
            Still working. A dataset that is opened for the first time gets scanned, which can take a minute.
          </p>
        )}
        {message && <Problem text={message} />}

        <div className="setup-foot">
          <button className="btn" disabled={!ready || starting} onClick={onGallery}>Gallery</button>
          <button className="btn" disabled={!ready || starting} onClick={onTools}>Tools</button>
          <button className="btn" disabled={!ready || starting} onClick={onDedup}>Dedup</button>
          <button className="btn" disabled={!ready || starting} onClick={onQuality}>Quality</button>
          <p className="muted">
            {ready ? "Gallery: every image with its labels. Tools: find duplicates, restore deleted images. Dedup: go through the duplicates. Quality: who has done what."
              : "Choose a dataset to use the Gallery, Tools, Dedup and Quality."}
          </p>
        </div>
      </div>
    </div>
  );
}
