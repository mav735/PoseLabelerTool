import { useCallback, useEffect, useRef, useState } from "react";
import { listJobs } from "./api";
import type { JobInfo } from "./types";

const BUSY_MS = 1500;
// Slow, but not off: other people and the server itself start jobs too.
const IDLE_MS = 10_000;

export function unfinished(j: JobInfo): boolean {
  return j.status === "queued" || j.status === "running";
}

export function percent(j: JobInfo): number {
  return j.total > 0 ? Math.min(100, Math.round((j.processed / j.total) * 100)) : 0;
}

/** The server's jobs, unfinished ones first and then newest first, kept up to
    date while the component is mounted. Jobs live on the server, so coming
    back to a screen finds them again without remembering anything here.

    `onFinish` gets every job that ended since the previous answer. `refresh`
    asks at once, for right after starting or cancelling a job. `stale` is true
    while the server does not answer; asking goes on. */
export function useJobs(onFinish?: (job: JobInfo) => void) {
  const [jobs, setJobs] = useState<JobInfo[]>([]);
  const [stale, setStale] = useState(false);
  const finish = useRef(onFinish);
  finish.current = onFinish;
  const poll = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    let timer = 0;
    let latest = 0;                              // newest poll; older answers are dropped
    let over: Set<number> | null = null;         // jobs already known to have ended

    poll.current = async () => {
      const mine = ++latest;
      window.clearTimeout(timer);
      let wait = BUSY_MS;
      try {
        const list = await listJobs();
        if (mine !== latest) return;
        setJobs(list);
        setStale(false);
        const known = over;
        const ended = list.filter((j) => !unfinished(j));
        over = new Set(ended.map((j) => j.id));
        if (known) ended.filter((j) => !known.has(j.id)).forEach((j) => finish.current?.(j));
        if (ended.length === list.length) wait = IDLE_MS;
      } catch {
        if (mine !== latest) return;
        setStale(true);
      }
      timer = window.setTimeout(() => void poll.current(), wait);
    };
    void poll.current();
    return () => { latest = -1; window.clearTimeout(timer); poll.current = async () => {}; };
  }, []);

  const refresh = useCallback(() => poll.current(), []);
  return { jobs, stale, refresh };
}

/** True once `busy` has lasted long enough to need an explanation. */
export function useSlow(busy: boolean, ms = 1500): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!busy) return;
    const id = window.setTimeout(() => setSlow(true), ms);
    return () => { window.clearTimeout(id); setSlow(false); };
  }, [busy, ms]);
  return slow;
}
