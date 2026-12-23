import type { CSSProperties, DragEvent } from "react";
import { ABSENT_COLOR, KPT_FULL_NAMES, KPT_SIDE, SIDE_COLORS, VIS_NAMES } from "./constants";
import { EyeButton } from "./EyeButton";

/** The same signs as on the picture: filled, ring, grey. */
function dotStyle(k: number, v: number): CSSProperties {
  const color = SIDE_COLORS[KPT_SIDE[k]];
  if (v === 0) return { background: ABSENT_COLOR, opacity: 0.45 };
  return v === 2 ? { background: color } : { boxShadow: `inset 0 0 0 1.5px ${color}` };
}

export function InstanceCard({ label, source, vs, selected, onSelect, onZoom, onAdd, onDragStart, hidden, onToggleHide }: {
  label: string;
  source: "gt" | "pred";
  vs: number[];
  selected?: boolean;
  onSelect?: () => void;
  onZoom?: () => void;
  /** For a prediction: take it over into the labels. */
  onAdd?: () => void;
  onDragStart?: (e: DragEvent) => void;
  hidden?: boolean;
  onToggleHide?: () => void;
}) {
  const visCount = vs.filter((v) => v > 0).length;
  const body = (
    <>
      <span className="inst-row">
        <span className={`tag ${source}`}>{source === "gt" ? "GT" : "PRED"}</span>
        <span className="inst-label">{label}</span>
        <span className="mono inst-vis">{visCount}/15</span>
      </span>
      <span className="strip">
        {vs.map((v, k) => (
          <span key={k} className="dot" style={dotStyle(k, v)} title={`${KPT_FULL_NAMES[k]}: ${VIS_NAMES[v]}`} />
        ))}
      </span>
    </>
  );
  return (
    <div className={`inst ${source}${selected ? " sel" : ""}${hidden ? " hidden" : ""}`}
         draggable={Boolean(onDragStart)} onDragStart={onDragStart}>
      {onSelect
        ? <button type="button" className="inst-main" aria-pressed={Boolean(selected)}
                  title="Click to select, double-click to zoom in" onClick={onSelect} onDoubleClick={onZoom}>{body}</button>
        : <div className="inst-main">{body}</div>}
      {onAdd && <button type="button" className="inst-add" aria-label={`Add ${label}`}
                        title="Add this prediction to the labels" onClick={onAdd}>Add</button>}
      {onToggleHide && <EyeButton on={!hidden} onToggle={onToggleHide} />}
    </div>
  );
}
