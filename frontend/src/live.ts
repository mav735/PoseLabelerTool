import { useCallback, useRef, useState, type MutableRefObject } from "react";

/** State whose current value is also in a ref, for events that arrive before the next render. */
export function useLive<T>(init: T | (() => T)): [T, MutableRefObject<T>, (next: T) => void] {
  const [value, setValue] = useState(init);
  const ref = useRef(value);
  const set = useCallback((next: T) => { ref.current = next; setValue(() => next); }, []);
  return [value, ref, set];
}
