import { useEffect, useRef } from "react";

/** The key a shortcut is written as: "k", "0", "[", "?", "Enter", "ArrowLeft"…

    On a Latin layout this is the letter that was typed. On any other layout
    (Cyrillic, Greek…) `event.key` is a letter no shortcut uses, so the
    physical key decides. Caps Lock never matters. */
export function keyOf(e: Pick<KeyboardEvent, "key" | "code" | "shiftKey">): string {
  const code = e.code ?? "";
  if (e.key === "?" || (code === "Slash" && e.shiftKey)) return "?";
  if (code.startsWith("Key")) {
    return /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() : code.slice(3).toLowerCase();
  }
  if (code.startsWith("Digit")) return code.slice(5);
  if (code === "BracketLeft") return "[";
  if (code === "BracketRight") return "]";
  return e.key.length === 1 ? e.key.toLowerCase() : e.key;
}

export interface Hotkey {
  key: string;
  run: () => void;
  /** Ctrl on Windows/Linux, Cmd on macOS. Default: must NOT be held. */
  ctrl?: boolean;
  shift?: boolean;
  /** Fire again while the key is held. Only for harmless steps like nudging:
      a held "drop" would otherwise run through the queue. */
  repeat?: boolean;
}

function typing(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return true;
  return t instanceof HTMLInputElement && !["checkbox", "radio", "button", "range"].includes(t.type);
}

export function matchHotkey(e: KeyboardEvent, keys: Hotkey[]): Hotkey | null {
  if (e.altKey || typing(e.target)) return null;
  const k = keyOf(e);
  const ctrl = e.ctrlKey || e.metaKey;
  return keys.find((h) => h.key === k && Boolean(h.ctrl) === ctrl
    && (k === "?" || Boolean(h.shift) === e.shiftKey)) ?? null;
}

/** Page-wide shortcuts, alive wherever the focus is. An unlisted combination,
    such as Ctrl+C, is left to the browser. */
export function useHotkeys(keys: Hotkey[], enabled = true): void {
  const ref = useRef(keys);
  ref.current = keys;
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      const hit = matchHotkey(e, ref.current);
      if (!hit) return;
      // Also stops Enter from "clicking" whichever button has the focus.
      e.preventDefault();
      if (e.repeat && !hit.repeat) return;
      hit.run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}
