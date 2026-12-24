import { useRef, useState, type ReactNode } from "react";
import { cancelJob, explain, startJob } from "./api";
import { plural } from "./format";
import { percent, unfinished, type useJobs } from "./hooks";
import { Problem } from "./Problem";
import type { JobInfo } from "./types";

function outcome(j: JobInfo): string {
  if (j.status === "error") return `Failed: ${j.message || "no reason given"}`;
  if (j.status === "canceled") return "Canceled.";
  const { flagged, pairs, skipped } = (j.result ?? {}) as Record<string, number | undefined>;
  return "Last run: "
    + (flagged !== undefined ? `${plural(flagged, "disputed image")} found`
      : pairs !== undefined ? `${plural(pairs, "pair")} found` : "finished")
    + (skipped ? `, ${skipped.toLocaleString("en")} skipped because they could not be checked` : "")
    + (j.message ? `. ${j.message}` : "");
}

function JobLine({ job, stale, onChanged }: { job: JobInfo; stale: boolean; onChanged: () => Promise<void> }) {
  const [canceling, setCanceling] = useState(false);
  const [err, setErr] = useState("");
  if (!unfinished(job)) {
    return <p className={`job-end${job.status === "error" ? " bad" : ""}`} role="status">{outcome(job)}</p>;
  }
  async function cancel() {
    setCanceling(true); setErr("");
    try { await cancelJob(job.id); await onChanged(); }
    catch (e) { setErr(`Could not cancel: ${explain(e)}`); setCanceling(false); }
  }
  return (
    <div className="jobstatus">
      <div className="job-row">
        <span>
          {canceling ? "Canceling…"
            : job.status === "queued" ? "Waiting for its turn…"
            : !job.total ? "Starting…"
            : `${job.processed.toLocaleString("en")} of ${plural(job.total, "image")} · ${percent(job)}%`}
          {stale && " · the server does not answer, still trying"}
        </span>
        <button className="btn small" disabled={canceling} onClick={() => void cancel()}>Cancel</button>
      </div>
      <div className="bar"><div className="fill" style={{ width: `${percent(job)}%` }} /></div>
      {err && <Problem text={err} />}
    </div>
  );
}

/** The newest job of a kind, or the unfinished one: that is how the server sorts them. */
export function jobOf(jobs: JobInfo[], dataset: string, type: JobInfo["type"]): JobInfo | undefined {
  return jobs.find((j) => j.type === type && j.dataset === dataset);
}

/** Starts a job and follows it to its result, whoever started it. */
export function JobRun({ dataset, type, label, params, wrong, jobs: { jobs, stale, refresh }, children }: {
  dataset: string;
  type: "oracle" | "dedup";
  label: string;
  /** null while something is missing or wrong; `wrong` says what. */
  params: Record<string, unknown> | null;
  wrong: string;
  jobs: ReturnType<typeof useJobs>;
  /** What to set before the start, next to the button. */
  children?: ReactNode;
}) {
  const [tried, setTried] = useState(false);
  const [err, setErr] = useState("");
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const job = jobOf(jobs, dataset, type);
  const running = job !== undefined && unfinished(job);

  async function start() {
    setTried(true);
    if (startingRef.current || !params) return;
    startingRef.current = true;
    setStarting(true); setErr("");
    try { await startJob(dataset, type, params); }
    catch (e) { setErr(`Could not start: ${explain(e)}`); }
    await refresh();                       // also after "already running": show that one
    startingRef.current = false;
    setStarting(false);
  }

  const problem = !params ? tried && wrong : err;
  return (
    <>
      {!running && (
        <div className="job-start">
          {children}
          <button className="btn" disabled={starting} onClick={() => void start()}>{starting ? "Starting…" : label}</button>
        </div>
      )}
      {!running && problem && <Problem text={problem} />}
      {job && <JobLine key={job.id} job={job} stale={stale} onChanged={refresh} />}
    </>
  );
}
