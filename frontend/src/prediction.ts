import { explain, getPred } from "./api";
import { NUM_KPTS } from "./constants";
import type { Box, EInstance } from "./editor";
import { useFetched } from "./fetched";
import type { PredPerson } from "./types";

/** One person as the model sees them, inside the image. The id is below zero and
    is never used again, so it fits next to the ids of labelled people. */
export interface PredInstance extends EInstance { box: Box; conf: number; }

export interface Prediction {
  /** "off": no model is chosen. */
  status: "off" | "loading" | "ready" | "failed";
  people: PredInstance[];
  error: string;
}

/** Why there is nothing to take, as a sentence. */
export const NOT_READY = {
  off: "No model is chosen, so nothing is suggested.",
  loading: "The model is still looking at this picture.",
  failed: "The model failed on this picture.",
};

interface Subject { stem: string; width: number; height: number; }

/** Small, so also those of another model, for switching back and forth. */
const KEPT = 12;

let lastId = 0;

export function toPeople(raw: PredPerson[], w: number, h: number): PredInstance[] {
  const x = (v: number) => Math.min(w, Math.max(0, v)), y = (v: number) => Math.min(h, Math.max(0, v));
  return raw.map((p) => ({
    id: --lastId,
    conf: p.conf,
    box: [x(p.box[0]), y(p.box[1]), x(p.box[2]), y(p.box[3])],
    kpts: Array.from({ length: NUM_KPTS }, (_, k) => {
      const [px, py, v] = p.kpts[k] ?? [0, 0, 0];
      return { x: x(px), y: y(py), v };
    }),
  }));
}

/** The model's people for one image. Like useImage, it never returns an answer
    for another image or model, and `ahead` gets one in advance. */
export function usePrediction(dataset: string, image: Subject, model: string | null):
    { pred: Prediction; retry: () => void; ahead: (image: Subject) => void } {
  const keyOf = (i: Subject) => JSON.stringify([dataset, i.stem, model]);
  const get = (i: Subject) => async () => toPeople(await getPred(dataset, i.stem, model ?? ""), i.width, i.height);
  const { answer, retry, ahead } = useFetched(model ? keyOf(image) : null, get(image), KEPT);
  return {
    pred: {
      status: model ? answer.status : "off",
      people: answer.value ?? [],
      error: answer.status === "failed" ? explain(answer.error) : "",
    },
    retry,
    ahead: (next) => { if (model) ahead(keyOf(next), get(next)); },
  };
}
