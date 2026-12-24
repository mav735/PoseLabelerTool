import { beforeEach, describe, it, expect, vi } from "vitest";
import { act, render } from "@testing-library/react";
import * as api from "./api";
import { ApiError } from "./api";
import { toPeople, usePrediction, type Prediction } from "./prediction";
import type { Kpt, PredPerson } from "./types";

const raw = (x = 10): PredPerson => ({
  kpts: Array.from({ length: 15 }, () => [x, 10, 2] as Kpt), box: [0, 0, 20, 20], conf: 0.8,
});
const image = (stem: string) => ({ stem, width: 100, height: 50 });

let pred: Prediction, ahead: (i: ReturnType<typeof image>) => void, retry: () => void;
const statuses: string[] = [];
function Probe({ stem, model }: { stem: string; model: string | null }) {
  ({ pred, ahead, retry } = usePrediction("ds", image(stem), model));
  statuses.push(pred.status);
  return null;
}
const asked = () => vi.mocked(api.getPred).mock.calls.map(([, stem, model]) => `${stem}/${model}`);

beforeEach(() => {
  vi.restoreAllMocks();
  statuses.length = 0;
  vi.spyOn(api, "getPred").mockImplementation(async () => [raw()]);
});

describe("toPeople", () => {
  it("keeps points and box inside the image, where the trainer wants them", () => {
    const [p] = toPeople([{ kpts: [[-3, 60, 2]], box: [-2, 1, 101, 55], conf: 0.7 }], 100, 50);
    expect(p.kpts[0]).toEqual({ x: 0, y: 50, v: 2 });
    expect(p.kpts).toHaveLength(15);
    expect(p.box).toEqual([0, 1, 100, 50]);
  });

  it("gives ids below zero that never come back", () => {
    const ids = [...toPeople([raw(), raw()], 100, 50), ...toPeople([raw()], 100, 50)].map((p) => p.id);
    expect(ids.every((id) => id < 0)).toBe(true);
    expect(new Set(ids).size).toBe(3);
  });
});

describe("usePrediction", () => {
  it("asks for nothing without a model", async () => {
    const { rerender } = render(<Probe stem="1" model={null} />);
    rerender(<Probe stem="1" model="" />);
    await act(async () => {});
    expect(pred).toEqual({ status: "off", people: [], error: "" });
    expect(api.getPred).not.toHaveBeenCalled();
  });

  it("has what was fetched in advance at once, for the model of then only", async () => {
    const { rerender } = render(<Probe stem="1" model="a.pt" />);
    await act(async () => {});
    await act(async () => ahead(image("2")));
    statuses.length = 0;
    rerender(<Probe stem="2" model="a.pt" />);
    expect(statuses).not.toContain("loading");
    rerender(<Probe stem="2" model="b.pt" />);
    expect(pred.status).toBe("loading");
    await act(async () => {});
    rerender(<Probe stem="2" model="a.pt" />);
    expect(pred.status).toBe("ready");
    expect(asked()).toEqual(["1/a.pt", "2/a.pt", "2/b.pt"]);
  });

  it("says why it failed, and tries again", async () => {
    vi.mocked(api.getPred).mockRejectedValueOnce(new ApiError("/api/pred", 500, "The model file is broken."));
    render(<Probe stem="1" model="a.pt" />);
    await act(async () => {});
    expect(pred).toEqual({ status: "failed", people: [], error: "The model file is broken." });
    await act(async () => retry());
    expect(pred.people).toHaveLength(1);
  });
});
