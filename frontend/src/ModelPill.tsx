import { NOT_READY, type Prediction } from "./prediction";

/** Says on the picture that these are not the labels, while M is held. */
export function ModelPill({ pred }: { pred: Prediction }) {
  return (
    <div className="model-pill" role="status">
      {pred.status !== "ready" ? NOT_READY[pred.status]
        : pred.people.length === 0 ? "The model found nobody" : "What the model sees"}
    </div>
  );
}
