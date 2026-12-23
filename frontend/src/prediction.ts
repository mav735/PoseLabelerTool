import { useEffect, useState } from "react";
import { explain, getPred } from "./api";
import { NUM_KPTS } from "./constants";
import { fitBox, type EInstance } from "./editor";
import type { Kpt } from "./types";

export interface Prediction {
  /** "off": no model is chosen. */
  status: "off" | "loading" | "ready" | "failed";
  people: EInstance[];
  error: string;
}

const NONE: Prediction = { status: "off", people: [], error: "" };
const LOADING: Prediction = { status: "loading", people: [], error: "" };

function toPeople(raw: { kpts: Kpt[] }[], w: number, h: number): EInstance[] {
  return raw.map((p, id) => {
    const kpts = Array.from({ length: NUM_KPTS }, (_, k) => {
      const [x, y, v] = p.kpts[k] ?? [0, 0, 0];
      return { x, y, v };
    });
    return { id, kpts, box: fitBox(kpts, w, h) };
  });
}

/** The model's people for one image. Like useImage, it never returns an answer for another image. */
export function usePrediction(dataset: string, image: { stem: string; width: number; height: number },
                              model: string): { pred: Prediction; retry: () => void } {
  const key = JSON.stringify([dataset, image.stem, model]);
  const [state, setState] = useState<{ key: string; pred: Prediction }>({ key, pred: LOADING });
  const [attempt, setAttempt] = useState(0);
  const { stem, width, height } = image;
  useEffect(() => {
    if (!model) return;
    let alive = true;
    const done = (pred: Prediction) => { if (alive) setState({ key, pred }); };
    done(LOADING);
    getPred(dataset, stem, model).then(
      (raw) => done({ status: "ready", people: toPeople(raw, width, height), error: "" }),
      (e) => done({ status: "failed", people: [], error: explain(e) }),
    );
    return () => { alive = false; };
  }, [key, attempt, dataset, stem, model, width, height]);
  return {
    pred: !model ? NONE : state.key === key ? state.pred : LOADING,
    retry: () => setAttempt((n) => n + 1),
  };
}
