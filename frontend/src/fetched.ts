import { useEffect, useRef, useState } from "react";

/** The latest few answers by key, those still on their way included. A failure
    is not kept, so asking again tries again. */
export function keepLatest<T>(limit: number) {
  const kept = new Map<string, { answer: Promise<T>; value?: T }>();
  return {
    /** The answer, if it is here already. */
    peek: (key: string): T | undefined => kept.get(key)?.value,
    get(key: string, fetch: () => Promise<T>): Promise<T> {
      let entry = kept.get(key);
      if (!entry) {
        const fresh: { answer: Promise<T>; value?: T } = { answer: fetch() };
        fresh.answer.then(
          (value) => { fresh.value = value; },
          () => { if (kept.get(key) === fresh) kept.delete(key); });
        entry = fresh;
      }
      kept.delete(key);
      kept.set(key, entry); // the one used last goes last
      for (const oldest of kept.keys()) {
        if (kept.size <= limit) break;
        kept.delete(oldest);
      }
      return entry.answer;
    },
  };
}

export type Answer<T> =
  | { status: "loading"; value: null; error: null }
  | { status: "ready"; value: T; error: null }
  | { status: "failed"; value: null; error: unknown };

const LOADING = { status: "loading", value: null, error: null } as const;

/** What `fetch` gives for `key`; null asks for nothing. The answer always belongs
    to the `key` of this very render: a late one for another key is never returned.
    The last `limit` answers are kept while the screen is open. `ahead` fetches
    one that will be needed soon; it is then there without a render in between. */
export function useFetched<T>(key: string | null, fetch: () => Promise<T>, limit: number) {
  const [store] = useState(() => keepLatest<T>(limit));
  const [state, setState] = useState<{ key: string | null; answer: Answer<T> }>({ key, answer: LOADING });
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(fetch);
  latest.current = fetch;

  useEffect(() => {
    if (key === null) return;
    let alive = true;
    const done = (answer: Answer<T>) => { if (alive) setState({ key, answer }); };
    if (store.peek(key) === undefined) done(LOADING);
    store.get(key, latest.current).then(
      (value) => done({ status: "ready", value, error: null }),
      (error) => done({ status: "failed", value: null, error }));
    return () => { alive = false; };
  }, [store, key, attempt]);

  const here = key === null ? undefined : store.peek(key);
  const answer: Answer<T> = here !== undefined ? { status: "ready", value: here, error: null }
    : state.key === key ? state.answer : LOADING;
  return {
    answer,
    retry: () => setAttempt((n) => n + 1),
    ahead: (next: string, get: () => Promise<T>) => { store.get(next, get).catch(() => { /* asked again when needed */ }); },
  };
}
