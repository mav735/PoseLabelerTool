import { useEffect } from "react";
import { keyOf } from "./hotkeys";
import { useLive } from "./live";

/** A mode that lasts while `key` is held. Going down is an ordinary shortcut,
    `{ key, run: press }`. It ends with the key, and with the focus of the window:
    a key that goes up in another window is never seen here. */
export function useHeld(key: string) {
  const [held, ref, set] = useLive(false);
  useEffect(() => {
    const up = (e: KeyboardEvent) => { if (keyOf(e) === key) set(false); };
    const blur = () => set(false);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => { window.removeEventListener("keyup", up); window.removeEventListener("blur", blur); };
  }, [key, set]);
  return { held, ref, press: () => set(true) };
}
