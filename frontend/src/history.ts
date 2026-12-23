/** Undo history. Steps that share a `tag` are one step: a whole drag, or a held
    arrow key, is taken back at once. */
export interface History<T> { past: T[]; now: T; next: T[]; tag: string | null; }

export function begin<T>(now: T): History<T> {
  return { past: [], now, next: [], tag: null };
}

export function commit<T>(h: History<T>, now: T, tag: string | null = null): History<T> {
  if (now === h.now) return h;
  if (tag !== null && tag === h.tag) return { ...h, now };
  return { past: [...h.past, h.now], now, next: [], tag };
}

export function undo<T>(h: History<T>): History<T> {
  if (h.past.length === 0) return h;
  return { past: h.past.slice(0, -1), now: h.past[h.past.length - 1], next: [h.now, ...h.next], tag: null };
}

export function redo<T>(h: History<T>): History<T> {
  if (h.next.length === 0) return h;
  return { past: [...h.past, h.now], now: h.next[0], next: h.next.slice(1), tag: null };
}
