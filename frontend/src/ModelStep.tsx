import { Problem } from "./Problem";

export type Model = { name: string; path: string };

export function ModelStep({ model, models, error, onModel, onRetry }: {
  model: string | null;
  /** null while loading. */
  models: Model[] | null;
  error: string;
  onModel: (m: string) => void; onRetry: () => void;
}) {
  return (
    <div className="step-body">
      <p className="muted">
        A model draws its own guess next to the labels (PRED), and the oracle in Tools needs one.
        You can review without it.
      </p>
      {error ? <Problem text={error} onRetry={onRetry} />
        : models === null ? <p className="skeleton" role="status">Loading models…</p>
        : models.length === 0 ? <p className="muted">There are no .pt files in the models folder on the server.</p>
        : (
          <div className="options scroll">
            {models.map((m) => (
              <button key={m.path} className={`option${m.path === model ? " sel" : ""}`}
                      aria-pressed={m.path === model} onClick={() => onModel(m.path)}>
                <span className="option-title">{m.path}</span>
              </button>
            ))}
          </div>
        )}
      <button className="btn" onClick={() => onModel("")}>Continue without a model</button>
    </div>
  );
}
