import type { ReactNode } from "react";

/** A button that acts once per gesture: a double click, or Enter held down,
    must not run on into the next image. `many` is for harmless steps. */
export function ActionButton({ kind = "", hotkey, title, disabled, many, dot, onAct, children }: {
  kind?: string;
  hotkey?: string;
  title: string;
  disabled?: boolean;
  many?: boolean;
  dot?: boolean;
  onAct: () => void;
  children: ReactNode;
}) {
  return (
    <button type="button" className={`action-btn ${kind}`} title={title} disabled={disabled}
            onClick={(e) => { if (many || e.detail <= 1) onAct(); }}
            onKeyDown={(e) => { if (e.repeat) e.preventDefault(); }}>
      {dot && <span className="dot" />}{children}{hotkey && <kbd>{hotkey}</kbd>}
    </button>
  );
}
