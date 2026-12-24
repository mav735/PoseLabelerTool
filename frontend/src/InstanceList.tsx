import type { EInstance } from "./editor";
import { InstanceCard } from "./InstanceCard";
import type { Prediction } from "./prediction";
import { nextToTake, takeable, type Suggestions, type Verdict } from "./suggest";

function opinionOf(v: Verdict): string {
  switch (v.kind) {
    case "same": return v.own ? "✓ changed by you" : "✓ same as the model";
    case "points": return v.points.length === 1 ? "1 point differs" : `${v.points.length} points differ`;
    case "pose": return "Different pose";
    case "weak": return "The model is not sure here";
    case "unseen": return "The model sees nobody here";
  }
}

/** Where the model stands, in one line. */
function ModelLine({ pred, suggestions, onRetry, onTakeAll }: {
  pred: Prediction; suggestions: Suggestions | null; onRetry: () => void; onTakeAll: () => void;
}) {
  const count = suggestions ? takeable(suggestions).length : 0;
  const text = {
    off: "No model, no suggestions",
    loading: "The model is looking at the picture…",
    failed: `No suggestions: ${pred.error}`,
    ready: !suggestions ? "Suggestions wait until this person is done"
      : count > 0 ? (count === 1 ? "1 suggestion" : `${count} suggestions`)
      : pred.people.length === 0 ? "The model found nobody"
      : [...suggestions.verdicts.values()].every((v) => v.kind === "same" && !v.own) && suggestions.verdicts.size > 0
        ? "✓ The model agrees" : "Nothing to suggest",
  }[pred.status];
  return (
    <div className={`model-line ${pred.status}`} role="status">
      <span title={text}>{text}</span>
      {pred.status === "failed" && <button type="button" onClick={onRetry}>Retry</button>}
      {count > 1 && (
        <button type="button" title="Take everything the model suggests on this image"
                onClick={(e) => { if (e.detail <= 1) onTakeAll(); }}>Take all <kbd>⇧P</kbd></button>
      )}
    </div>
  );
}

/** The people of an image: those in the labels, then those only the model sees.
    `suggestions` is null while there are none, because the model has not answered
    or because somebody is being added. */
export function InstanceList({
  people, pred, suggestions, selected, onSelect, onZoom, onTake, onTakeAll, onRetry, hidden, onToggleHide, empty,
}: {
  people: EInstance[];
  pred: Prediction;
  suggestions: Suggestions | null;
  selected: number | null;
  onSelect: (id: number) => void;
  onZoom: (id: number) => void;
  onTake: (id: number) => void;
  onTakeAll: () => void;
  onRetry: () => void;
  hidden?: ReadonlySet<number>;
  onToggleHide?: (id: number) => void;
  /** What to say when nobody is labelled. */
  empty: string;
}) {
  const next = suggestions && nextToTake(suggestions, selected);
  const can = suggestions ? takeable(suggestions) : [];
  const card = (inst: EInstance) => ({
    vs: inst.kpts.map((k) => k.v), selected: inst.id === selected, next: inst.id === next,
    onSelect: () => onSelect(inst.id), onZoom: () => onZoom(inst.id),
    onTake: can.includes(inst.id) ? () => onTake(inst.id) : undefined,
  });
  const opinion = (id: number) => {
    const v = suggestions?.verdicts.get(id);
    return pred.status === "off" ? undefined : v ? opinionOf(v) : "";
  };
  return (
    <>
      <ModelLine pred={pred} suggestions={suggestions} onRetry={onRetry} onTakeAll={onTakeAll} />
      {people.length === 0 && <p className="side-empty">{empty}</p>}
      {people.map((inst, i) => (
        <InstanceCard key={inst.id} label={`Player ${i + 1}`} opinion={opinion(inst.id)} {...card(inst)}
          hidden={hidden?.has(inst.id)} onToggleHide={onToggleHide && (() => onToggleHide(inst.id))} />
      ))}
      {suggestions?.extra.map((inst) => (
        <InstanceCard key={inst.id} label={`New · ${inst.conf.toFixed(2)}`} opinion="Not in the labels" suggested {...card(inst)} />
      ))}
    </>
  );
}
