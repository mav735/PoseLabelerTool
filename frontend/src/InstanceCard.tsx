import type { CSSProperties } from "react";
import { ABSENT_COLOR, KPT_FULL_NAMES, KPT_SIDE, SIDE_COLORS, VIS_NAMES } from "./constants";
import { EyeButton } from "./EyeButton";

/** The same signs as on the picture: filled, ring, grey. */
function dotStyle(k: number, v: number): CSSProperties {
  const color = SIDE_COLORS[KPT_SIDE[k]];
  if (v === 0) return { background: ABSENT_COLOR, opacity: 0.45 };
  return v === 2 ? { background: color } : { boxShadow: `inset 0 0 0 1.5px ${color}` };
}

/** One person in the list. */
export function InstanceCard({ label, vs, opinion, suggested, selected, onSelect, onZoom, onTake, next, hidden, onToggleHide }: {
  label: string;
  vs: number[];
  /** What the model thinks of this person. Empty while that is not known: the line stays free.
      Left out: nobody was asked. */
  opinion?: string;
  /** Somebody only the model sees. */
  suggested?: boolean;
  selected: boolean;
  onSelect: () => void;
  onZoom: () => void;
  /** There is a suggestion to take. */
  onTake?: () => void;
  /** It is the one that P takes now. */
  next?: boolean;
  hidden?: boolean;
  onToggleHide?: () => void;
}) {
  return (
    <div className={`inst${suggested ? " suggested" : ""}${selected ? " sel" : ""}${hidden ? " hidden" : ""}`}>
      <button type="button" className="inst-main" aria-pressed={selected}
              title="Click to select, double-click to zoom in" onClick={onSelect} onDoubleClick={onZoom}>
        <span className="inst-row">
          <span className="inst-label">{label}</span>
          <span className="strip">
            {vs.map((v, k) => (
              <span key={k} className="dot" style={dotStyle(k, v)} title={`${KPT_FULL_NAMES[k]}: ${VIS_NAMES[v]}`} />
            ))}
          </span>
          <span className="inst-vis">{vs.filter((v) => v > 0).length}/15</span>
        </span>
        {opinion !== undefined && <span className={"opinion" + (onTake ? " differs" : "")}>{opinion || <>&nbsp;</>}</span>}
      </button>
      {onTake && (
        <button type="button" className={"inst-take" + (next ? " next" : "")} aria-label={`Take the suggestion for ${label}`}
                title={suggested ? "Add this person to the labels" : "Take what the model suggests for this person"}
                onClick={(e) => { if (e.detail <= 1) onTake(); }}>
          <kbd>P</kbd>
        </button>
      )}
      {onToggleHide && <EyeButton on={!hidden} onToggle={onToggleHide} />}
    </div>
  );
}
