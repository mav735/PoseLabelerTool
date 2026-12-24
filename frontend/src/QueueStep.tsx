import { useEffect, useState } from "react";
import { stats as apiStats } from "./api";
import { percent, unfinished, useSlow, type useJobs } from "./hooks";
import { jobOf, JobRun } from "./JobRun";
import { ModelPicker } from "./ModelPicker";
import type { Order, Queue, Task } from "./types";

const TASKS: { key: Task; label: string; about: string }[] = [
  { key: "all", label: "All images", about: "Every image that nobody has reviewed yet." },
  { key: "model", label: "Labelled by a model", about: "A model made the labels, and nobody has checked them yet." },
  { key: "unsure", label: "Questions", about: "Images that somebody was not sure about and left for others." },
];
const ORDERS: { key: Order; label: string; about: string }[] = [
  { key: "name", label: "By name", about: "One file after the other." },
  { key: "disputed", label: "Disputed first", about: "Where a model disagrees the most." },
];

export function taskLabel(task: Task): string {
  return TASKS.find((t) => t.key === task)!.label;
}

export function queueLabel({ task, order }: Queue): string {
  return taskLabel(task) + (order === "disputed" ? ", disputed first" : "");
}

type Stats = Awaited<ReturnType<typeof apiStats>>;
type Counts = Partial<Record<Task, Stats | null>>;

function countText(s: Stats | null | undefined): string {
  if (s === undefined) return "…";
  if (s === null) return "count unavailable";
  return `${s.todo.toLocaleString("en")} left` + (s.leased > 0 ? `, ${s.leased.toLocaleString("en")} open now` : "");
}

/** Which images to go through, and in which order. Give it a `key` per dataset. */
export function QueueStep({ dataset, queue, onQueue, model, onModel, jobs, passes, disabled = false }: {
  dataset: string;
  queue: Queue; onQueue: (q: Queue) => void;
  /** The model of the review: null until chosen, "" for none. */
  model: string | null; onModel: (m: string) => void;
  jobs: ReturnType<typeof useJobs>;
  /** Goes up when a pass of a model has ended, which changes the counts. */
  passes: number;
  disabled?: boolean;
}) {
  // null means "the count could not be fetched" -- distinct from a real 0.
  // Empty while loading.
  const [counts, setCounts] = useState<Counts>({});
  const [gone, setGone] = useState<Task | null>(null);
  const [passModel, setPassModel] = useState(model || null);

  useEffect(() => {
    let canceled = false;
    // All at once, so that the options below do not appear one by one.
    void Promise.all(TASKS.map(({ key }) => apiStats(dataset, key).catch(() => null))).then((got) => {
      if (!canceled) setCounts(Object.fromEntries(TASKS.map(({ key }, i) => [key, got[i]])));
    });
    return () => { canceled = true; };
  }, [dataset, passes]);

  const slow = useSlow(counts.all === undefined);
  const none = (task: Task) => { const s = counts[task]; return Boolean(s) && s!.todo + s!.leased === 0; };
  const offered = TASKS.filter(({ key }) => key === "all" || (counts[key] === undefined ? key === queue.task : !none(key)));

  // The queue of the last session can be empty by now, or belong to another dataset.
  useEffect(() => {
    if (queue.task === "all" || !none(queue.task)) return;
    setGone(queue.task);
    onQueue({ ...queue, task: "all" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [counts, queue.task]);

  const pass = jobOf(jobs.jobs, dataset, "oracle");
  const passing = pass !== undefined && unfinished(pass);
  const disputed = counts[queue.task]?.disputed;
  const disputedText = passing ? (pass.total ? `searching, ${percent(pass)}%` : "searching…")
    : disputed ? `${disputed.toLocaleString("en")} left` : disputed === 0 ? "none" : "";

  function choose(next: Partial<Queue>) { setGone(null); onQueue({ ...queue, ...next }); }

  return (
    <div className="step-body">
      {slow && (
        <p className="info" role="status">
          Scanning {dataset}: opening a dataset for the first time reads every image, which can take a minute.
        </p>
      )}
      {gone && (
        <p className="info" role="status">
          {gone === "unsure" ? "No questions are left" : "Nothing labelled by a model is left to check"} in {dataset},
          so the queue is all images now.
        </p>
      )}
      <fieldset className="queue-part" disabled={disabled}>
        <legend>Which images</legend>
        <div className="options">
          {offered.map((t) => (
            <button key={t.key} className={`option${queue.task === t.key ? " sel" : ""}`}
                    aria-pressed={queue.task === t.key} onClick={() => choose({ task: t.key })}>
              <span className="option-title">{t.label}</span>
              <span className="option-count">{countText(counts[t.key])}</span>
              <span className="option-about">
                {t.key === "all" && none("all") ? "Nothing is left to review. The gallery opens any image again." : t.about}
              </span>
            </button>
          ))}
        </div>
      </fieldset>
      <fieldset className="queue-part" disabled={disabled}>
        <legend>In which order</legend>
        <div className="options pair">
          {ORDERS.map((o) => (
            <button key={o.key} className={`option${queue.order === o.key ? " sel" : ""}`}
                    aria-pressed={queue.order === o.key} onClick={() => choose({ order: o.key })}>
              <span className="option-title">{o.label}</span>
              {o.key === "disputed" && <span className="option-count">{disputedText}</span>}
              <span className="option-about">{o.about}</span>
            </button>
          ))}
        </div>
        {queue.order === "disputed" && (
          <>
            <p className="muted">
              For this a model goes through every image nobody has reviewed and compares its poses with the labels.
              {disputed === 0 ? " Nothing is disputed at the moment, so the images come by name."
                : disputed ? " Another pass replaces the result of the last one." : ""}
            </p>
            <JobRun dataset={dataset} type="oracle" label="Find disputed images" jobs={jobs}
              params={passModel ? { model: passModel, mode: "a", threshold: 0.3 } : null}
              wrong="Choose a model first. Models are the .pt files in the models folder on the server.">
              {/* Suggestions that somebody switched off in the review stay off. */}
              <ModelPicker model={passModel} label="Model to find disputed images with" none="Choose a model"
                onModel={(m) => { setPassModel(m); if (m && model !== "") onModel(m); }} />
            </JobRun>
          </>
        )}
      </fieldset>
    </div>
  );
}
