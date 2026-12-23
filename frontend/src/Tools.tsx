import { useRef, useState } from "react";
import { cancelJob, explain, startJob } from "./api";
import { parseNumber, plural } from "./format";
import { percent, unfinished, useJobs } from "./hooks";
import { Problem } from "./Problem";
import { Trash } from "./Trash";
import type { JobInfo } from "./types";

const MODES = {
  a: { label: "A · overall mismatch", max: 1,
    about: "From 0 (same as the model) to 1 (a person is missing or completely different). "
      + "0.3 is a good start; a lower value flags more." },
  b: { label: "B · worst keypoint", max: Infinity,
    about: "How far the worst point of a person is off, relative to the person's size: 0.3 is 30%. "
      + "Finds single misplaced points, but not missing or extra people." },
};

type Kind = "oracle" | "dedup";


function outcome(j: JobInfo): string {
  if (j.status === "error") return `Failed: ${j.message || "no reason given"}`;
  if (j.status === "canceled") return "Canceled.";
  const { flagged, pairs, skipped } = (j.result ?? {}) as Record<string, number | undefined>;
  return "Last run: "
    + (flagged !== undefined ? `${plural(flagged, "image")} flagged`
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

export function Tools({ dataset, model, onBack }: { dataset: string; model: string; onBack: () => void }) {
  const [mode, setMode] = useState<keyof typeof MODES>("a");
  const [oracleThr, setOracleThr] = useState("0.3");
  const [pool, setPool] = useState("all");
  const [dedupThr, setDedupThr] = useState("3.0");
  const [errs, setErrs] = useState<Partial<Record<Kind, string>>>({});
  const [starting, setStarting] = useState<Kind | "">("");
  const startingRef = useRef(false);
  const { jobs, stale, refresh } = useJobs();

  // The newest one, or the running one: that is how the server sorts them.
  const jobOf = (type: Kind) => jobs.find((j) => j.type === type && j.dataset === dataset);
  const setErr = (type: Kind, text: string) => setErrs((all) => ({ ...all, [type]: text }));

  async function launch(type: Kind, params: Record<string, unknown>) {
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(type); setErr(type, "");
    try {
      await startJob(dataset, type, params);
    } catch (e) {
      setErr(type, `Could not start: ${explain(e)}`);
    }
    await refresh();                       // also after "already running": show that one
    startingRef.current = false;
    setStarting("");
  }

  function runOracle() {
    const threshold = parseNumber(oracleThr);
    if (threshold > 0 && threshold <= MODES[mode].max) void launch("oracle", { model, mode, threshold });
    else setErr("oracle", `The threshold must be a number above 0${mode === "a" ? " and at most 1" : ""}, for example 0.3.`);
  }

  function runDedup() {
    const thresh = parseNumber(dedupThr);
    if (thresh > 0 && thresh <= 255) void launch("dedup", { pool, thresh });
    else setErr("dedup", "The threshold must be a number above 0 and at most 255, for example 3.");
  }

  function section(type: Kind, run: () => void, label: string, blocked: boolean) {
    const job = jobOf(type);
    const running = job !== undefined && unfinished(job);
    return (
      <>
        {!running && (
          <button className="btn" disabled={blocked || starting !== ""} onClick={run}>
            {starting === type ? "Starting…" : label}
          </button>
        )}
        {errs[type] && <Problem text={errs[type]!} />}
        {job && <JobLine key={job.id} job={job} stale={stale} onChanged={refresh} />}
      </>
    );
  }

  return (
    <div className="panel-wrap top">
      <div className="panel wide">
        <div className="panel-head">
          <button className="btn small" onClick={onBack}>← Setup</button>
          <h2>Tools</h2>
          <span className="muted">{dataset}</span>
        </div>

        <fieldset>
          <legend>Oracle: find bad labels</legend>
          <p className="muted">
            Compares every image nobody has reviewed with the model's prediction and flags the ones that
            disagree. The flagged images become the “Review bad” task, in place of the ones flagged before.
          </p>
          <p className="muted">
            {model ? `Uses the model ${model}.`
              : "Needs a model to compare with, and none is chosen. Go back to Setup and choose one in step 2."}
          </p>
          <label>compare by
            <select value={mode} onChange={(e) => setMode(e.target.value as keyof typeof MODES)}>
              {Object.entries(MODES).map(([key, m]) => <option key={key} value={key}>{m.label}</option>)}
            </select>
          </label>
          <label>threshold
            <input inputMode="decimal" value={oracleThr}
                   onChange={(e) => { setOracleThr(e.target.value); setErr("oracle", ""); }} />
          </label>
          <p className="muted">{MODES[mode].about}</p>
          {section("oracle", runOracle, "Run oracle", !model)}
        </fieldset>

        <fieldset>
          <legend>Dedup: find duplicates</legend>
          <p className="muted">
            Finds images that look almost the same as the one before them. This deletes nothing: the pairs go
            to the Dedup screen, where you decide.
          </p>
          <label>look in
            <select value={pool} onChange={(e) => setPool(e.target.value)}>
              <option value="all">all images</option>
              <option value="model">images of “Review model”</option>
              <option value="bad">images of “Review bad”</option>
            </select>
          </label>
          <label>threshold
            <input inputMode="decimal" value={dedupThr}
                   onChange={(e) => { setDedupThr(e.target.value); setErr("dedup", ""); }} />
          </label>
          <p className="muted">
            Average difference in brightness, 0 to 255. 3 is a good start; a higher value finds more pairs.
          </p>
          {section("dedup", runDedup, "Run dedup", false)}
        </fieldset>

        <Trash dataset={dataset} />
      </div>
    </div>
  );
}
