import { useEffect, useState } from "react";
import { stats as apiStats } from "./api";
import { useSlow } from "./hooks";
import type { Task } from "./types";

const TASKS: { key: Task; label: string; about: string }[] = [
  { key: "bad", label: "Review bad",
    about: "Images the oracle flagged because the model disagrees with the label, worst first." },
  { key: "model", label: "Review model",
    about: "Images labeled by a model (listed in model_labeled.txt) that nobody has checked yet." },
  { key: "all", label: "Review all",
    about: "Every image that nobody has reviewed yet." },
];

export function taskLabel(task: Task): string {
  return TASKS.find((t) => t.key === task)!.label;
}

type Stats = Awaited<ReturnType<typeof apiStats>>;

export function TaskStep({ dataset, task, onTask, disabled = false }: {
  dataset: string; task: Task | null; onTask: (t: Task) => void; disabled?: boolean;
}) {
  // null means "the count could not be fetched" -- distinct from a real 0,
  // which is what disables the button. undefined means "still loading".
  const [stats, setStats] = useState<Partial<Record<Task, Stats | null>>>({});
  useEffect(() => {
    let cancelled = false;
    setStats({});
    for (const { key } of TASKS) {
      apiStats(dataset, key).catch(() => null)
        .then((s) => { if (!cancelled) setStats((all) => ({ ...all, [key]: s })); });
    }
    return () => { cancelled = true; };
  }, [dataset]);

  const slow = useSlow(TASKS.some((t) => stats[t.key] === undefined));

  function count(s: Stats | null | undefined): string {
    if (s === undefined) return "…";
    if (s === null) return "count unavailable";
    return `${s.todo.toLocaleString("en")} left` + (s.leased > 0 ? `, ${s.leased.toLocaleString("en")} open now` : "");
  }

  return (
    <div className="step-body">
      {slow && (
        <p className="info" role="status">
          Scanning {dataset}: opening a dataset for the first time reads every image, which can take a minute.
        </p>
      )}
      <div className="options">
        {TASKS.map((t) => {
          const s = stats[t.key];
          return (
            <button key={t.key} className={`option${task === t.key ? " sel" : ""}`}
                    aria-pressed={task === t.key}
                    disabled={disabled || (s?.todo === 0 && s.leased === 0)} onClick={() => onTask(t.key)}>
              <span className="option-title">{t.label}</span>
              <span className="option-count">{count(s)}</span>
              <span className="option-about">
                {t.about}{t.key === "bad" && s?.total === 0 && " None yet: run the oracle in Tools."}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
