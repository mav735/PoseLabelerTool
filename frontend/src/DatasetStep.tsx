import { useRef, useState } from "react";
import { addDataset, explain, startDatasetDownload, startResolve, startSync } from "./api";
import { ago, duration, human, parseRepo } from "./format";
import { percent, unfinished } from "./hooks";
import { Problem } from "./Problem";
import type { DatasetInfo, JobInfo } from "./types";

type Act = "download" | "sync" | "resolve";

/** What a row says about its dataset, and the one thing that can be done about it. */
interface Status {
  text: string;
  bad?: boolean;
  /** Progress of a running job, 0-100. */
  pct?: number;
  act?: Act;
  label?: string;
  /** Asked before `act` runs: what it is going to do. */
  ask?: string;
}

const START: Record<Act, (name: string) => Promise<unknown>> = {
  download: (name) => startDatasetDownload(name),
  sync: (name) => startSync(name),
  resolve: (name) => startResolve(name),
};

export function notReady(r: DatasetInfo): string {
  if (r.sync_complete === false) return "Download incomplete";
  if (r.local) return "No images/ folder inside";
  return "Not downloaded";
}

function progress(j: JobInfo): string {
  if (j.status === "queued") return "Waiting for its turn…";
  if (j.type === "sync") return "Syncing…";
  if (j.type === "resolve") return "Comparing with the repo…";
  if (!j.total) return "Starting the download…";
  const rate = j.meta?.rate_bps ?? 0, eta = j.meta?.eta_seconds ?? null;
  return `Downloading ${percent(j)}% · ${human(j.processed)} of ${human(j.total)}`
    + (rate > 0 ? ` · ${human(rate)}/s` : "")
    + (eta !== null ? ` · ${duration(eta)} left` : "");
}

const reason = (message?: string) => message || "no reason given";

function statusOf(r: DatasetInfo, jobs: JobInfo[]): Status {
  const mine = jobs.filter((j) => j.dataset === r.name);
  const live = mine.find((j) => unfinished(j) && j.type !== "oracle" && j.type !== "dedup");
  if (live) return { text: progress(live), pct: live.total > 0 ? percent(live) : undefined };
  const last = (type: JobInfo["type"]) => mine.find((j) => j.type === type);
  const unsynced = r.pending_changes ? `${r.pending_changes.toLocaleString("en")} unsynced` : "";
  const join = (...parts: string[]) => parts.filter(Boolean).join(" · ");
  // An incomplete folder can hold unsynced work, too. A download would overwrite
  // it and is refused, so linking is the way on.
  const link = Boolean(r.repo) && r.unlinked;

  if (!r.ready && !link) {
    const state = notReady(r);
    if (!r.repo) return { text: r.local ? state : "Not on the server, and no repo to download it from" };
    if (r.auth_required) {
      return { text: `${state}. The server has no Hugging Face token (HF_TOKEN), so it cannot download it.` };
    }
    const dl = last("download");
    return dl?.status === "error"
      ? { text: `Download failed: ${reason(dl.message)}`, bad: true, act: "download", label: "Retry" }
      : { text: state, act: "download", label: "Download" };
  }

  if (!r.repo) return { text: "Only on this server" };
  if (r.sync_enabled === false && r.ready) return { text: join("Syncing is turned off on the server", unsynced) };

  if (r.auth_required) {
    return {
      text: join(r.ready ? "" : notReady(r), "The server has no Hugging Face token (HF_TOKEN), so it cannot sync", unsynced),
      bad: true,
    };
  }

  if (r.diverged || link) {
    const tried = last("resolve");
    const failed = tried?.status === "error" ? `Last try failed: ${reason(tried.message)}` : "";
    return r.diverged ? {
      text: join("Changed on Hugging Face since the last sync, so syncing is paused", unsynced, failed),
      bad: true, act: "resolve", label: "Resolve",
      ask: `This downloads what changed in ${r.repo}, keeps your version of every file that is not synced yet, `
        + "and turns syncing back on.",
    } : {
      text: join(r.ready ? "" : notReady(r), `Not linked to ${r.repo} yet, so nothing is synced`, unsynced, failed),
      bad: true, act: "resolve", label: "Link to repo",
      ask: `This downloads what is missing here from ${r.repo}, and uploads every file that differs, `
        + "so that your version replaces the one in the repo.",
    };
  }

  const sync: Partial<Status> = unsynced ? { act: "sync", label: "Sync now" } : {};
  const s = r.last_sync;
  if (s?.status === "error") {
    return { text: join(unsynced, `Last sync failed ${ago(s.at)}: ${reason(s.message)}`), bad: true, ...sync };
  }
  return { text: join(unsynced, s?.status === "done" ? `Synced ${ago(s.at)}` : "") || r.repo, ...sync };
}

export function DatasetStep({ dataset, rows, error, note, jobs, stale, report, onDataset, onChanged, onRetry }: {
  dataset: string;
  /** null while loading. */
  rows: DatasetInfo[] | null;
  error: string;
  /** Why the dataset of the last session cannot be used. */
  note: string;
  jobs: JobInfo[];
  /** The job progress is out of date because the server does not answer. */
  stale: boolean;
  /** The outcome of a job that has just ended, for the dataset `name`. */
  report: { name: string; text: string };
  onDataset: (name: string) => void;
  /** Something was started or added: look again. */
  onChanged: () => Promise<void>;
  onRetry: () => void;
}) {
  const [asking, setAsking] = useState("");
  const [failed, setFailed] = useState({ name: "", text: "" });
  const [busy, setBusy] = useState("");
  const busyRef = useRef(false);

  async function start(name: string, act: Act) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(name); setAsking(""); setFailed({ name: "", text: "" });
    try {
      await START[act](name);
    } catch (e) {
      setFailed({ name, text: `Could not start: ${explain(e)}` });
    }
    // Also after a refusal: "already running" means the row is out of date.
    await onChanged();
    busyRef.current = false;
    setBusy("");
  }

  return (
    <div className="step-body">
      {note && <p className="info" role="status">{note}</p>}
      {error && <Problem text={error} onRetry={onRetry} />}
      {rows === null && !error && <p className="skeleton" role="status">Loading datasets…</p>}
      {rows?.length === 0 && (
        <p className="muted">
          No datasets yet. Add a Hugging Face repo below, or put a folder with images/ and labels/ into
          the datasets folder on the server.
        </p>
      )}
      {stale && jobs.some(unfinished) && (
        <p className="info" role="status">The server does not answer. The progress below may be out of date.</p>
      )}
      <ul className="ds-list">
        {rows?.map((r) => {
          const s = statusOf(r, jobs);
          return (
            <li key={r.name} className={`ds-row${r.name === dataset ? " sel" : ""}${r.ready ? "" : " off"}`}>
              <span className="ds-dot" aria-hidden="true">{r.ready ? "●" : "○"}</span>
              <div className="ds-main">
                <button className="ds-pick" disabled={!r.ready} onClick={() => onDataset(r.name)}>{r.name}</button>
                <p className="ds-status">
                  {r.ready && r.size_bytes > 0 && `${human(r.size_bytes)} · `}
                  <span className={s.bad ? "bad" : ""}>{s.text}</span>
                </p>
                {s.pct !== undefined && <div className="bar"><div className="fill" style={{ width: `${s.pct}%` }} /></div>}
                {report.name === r.name && report.text && <p className="ds-status" role="status">{report.text}</p>}
                {failed.name === r.name && <p className="ds-status" role="alert"><span className="bad">{failed.text}</span></p>}
              </div>
              {s.act && asking !== r.name && (
                <button className="btn small" disabled={busy !== ""}
                        onClick={() => (s.ask ? setAsking(r.name) : void start(r.name, s.act!))}>
                  {busy === r.name ? "Starting…" : s.label}
                </button>
              )}
              {s.ask && asking === r.name && (
                <div className="ds-ask" role="group" aria-label={s.label}>
                  <p>{s.ask}</p>
                  <button className="btn small go" autoFocus onClick={() => void start(r.name, s.act!)}>{s.label}</button>
                  <button className="btn small" onClick={() => setAsking("")}>Cancel</button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {rows?.some((r) => r.catalog_error) && (
        <Problem text={`The dataset list on the server cannot be read: ${rows.find((r) => r.catalog_error)!.catalog_error}`} />
      )}
      <AddRepo onAdded={onChanged} />
    </div>
  );
}

function AddRepo({ onAdded }: { onAdded: () => Promise<void> }) {
  const [name, setName] = useState("");
  const [repo, setRepo] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const from = parseRepo(repo);
  // What the folder will be called when the name is left empty.
  const suggested = from.repo.split("/").filter(Boolean).pop() ?? "";

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const chosen = name.trim() || suggested;
    if (!chosen) { setErr("Enter a repo (owner/name) or a name."); return; }
    setBusy(true); setErr("");
    try {
      await addDataset({ name: chosen, repo: from.repo || undefined, revision: from.revision });
      setName(""); setRepo("");
      await onAdded();
    } catch (e) {
      setErr(`Could not add it: ${explain(e)}`);
    }
    setBusy(false);
  }

  return (
    <form className="ds-add" onSubmit={(e) => void add(e)}>
      {/* Labels sit above their field. A placeholder vanishes the moment
          someone starts typing — exactly when they still need to know what
          the field is. The placeholders are a hint, not a label. */}
      <div className="ds-field wide">
        <label htmlFor="ds-new-repo">Hugging Face repo</label>
        <input id="ds-new-repo" placeholder="owner/name or a link" value={repo}
               onChange={(e) => setRepo(e.target.value)} />
      </div>
      <div className="ds-field">
        <label htmlFor="ds-new-name">name (optional)</label>
        <input id="ds-new-name" placeholder={suggested} value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <button type="submit" className="btn small" disabled={busy}>{busy ? "Adding…" : "Add repo"}</button>
      {err && <Problem text={err} />}
    </form>
  );
}
