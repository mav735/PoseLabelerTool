import { useEffect, useRef, useState } from "react";
import { listModels } from "./api";

/** Which model to use. `model` is null until somebody has chosen; if the server
    has just one model, that one is chosen by itself. "" is a deliberate "none". */
export function ModelPicker({ model, onModel, none, label, disabled = false }: {
  model: string | null;
  onModel: (model: string) => void;
  /** What choosing no model is called here, e.g. "Suggestions off". */
  none: string;
  label: string;
  disabled?: boolean;
}) {
  const [paths, setPaths] = useState<string[] | null>(null); // null: not known
  const latest = useRef({ model, onModel });
  latest.current = { model, onModel };
  const pointer = useRef(false);
  useEffect(() => {
    let alive = true;
    listModels().then((list) => {
      if (!alive) return;
      setPaths(list.map((m) => m.path));
      if (latest.current.model === null && list.length === 1) latest.current.onModel(list[0].path);
    }, () => { /* the chosen one stays; the request for a prediction says what is wrong */ });
    return () => { alive = false; };
  }, []);

  const gone = Boolean(model) && paths !== null && !paths.includes(model!);
  const options = model && !paths?.includes(model) ? [model, ...(paths ?? [])] : paths ?? [];
  return (
    <select className="model-picker" aria-label={label} title={label} disabled={disabled}
            value={model ?? ""} onPointerDown={() => { pointer.current = true; }}
            // Back to the shortcuts, but the arrow keys have to get past the first model.
            onChange={(e) => { onModel(e.target.value); if (pointer.current) e.target.blur(); }}
            onKeyDown={(e) => {
              pointer.current = false;
              if (e.key === "Escape" || e.key === "Enter") e.currentTarget.blur();
            }}>
      <option value="">{none}</option>
      {options.map((p) => <option key={p} value={p}>{p === model && gone ? `${p} (not on the server)` : p}</option>)}
    </select>
  );
}
