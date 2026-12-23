import { useEffect, useRef } from "react";
import { heartbeat, release, releaseOnExit } from "./api";

const BEAT_MS = 30_000;

/** Holds lease `id` for as long as the image is open and gives it back when the
    screen or the page goes away. `onLost`: the image is no longer ours. After
    that, or with null, nothing is held. Returns `forget`: the lease is already
    settled, do not release it. */
export function useLease(id: number | null, onLost: () => void): { forget: () => void } {
  const held = useRef(id);
  const lost = useRef(onLost);
  lost.current = onLost;

  useEffect(() => {
    held.current = id;
    if (id === null) return;
    let alive = true;
    const beat = () => {
      heartbeat(id).then((r) => { if (alive && !r.ok) lost.current(); }, () => { /* next time */ });
    };
    // A sleeping laptop or a page brought back by "back" may have lost the lease: ask at once.
    const back = () => { if (document.visibilityState === "visible") beat(); };
    const leave = () => { if (held.current !== null) releaseOnExit(id); };
    const timer = setInterval(beat, BEAT_MS);
    document.addEventListener("visibilitychange", back);
    window.addEventListener("pageshow", back);
    window.addEventListener("pagehide", leave);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("pageshow", back);
      window.removeEventListener("pagehide", leave);
    };
  }, [id]);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Late enough to tell leaving from React's double mount in development.
      setTimeout(() => {
        if (!mounted.current && held.current !== null) release(held.current).catch(() => {});
      }, 0);
    };
  }, []);

  return { forget: () => { held.current = null; } };
}
