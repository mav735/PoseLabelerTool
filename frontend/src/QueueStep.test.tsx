import { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as api from "./api";
import { QueueStep } from "./QueueStep";
import type { JobInfo, Queue, Task } from "./types";

const all: Queue = { task: "all", order: "name" };
const disputed: Queue = { task: "all", order: "disputed" };
const count = (todo: number, over = {}) => ({ total: 10, done: 0, leased: 0, todo, unsure: 0, disputed: 0, ...over });
const pass = (over: Partial<JobInfo> = {}): JobInfo =>
  ({ id: 3, dataset: "people-v3", type: "oracle", status: "running", processed: 5, total: 20, ...over });

function counts(by: Partial<Record<Task, ReturnType<typeof count>>>) {
  return vi.spyOn(api, "stats").mockImplementation(async (_dataset, task) => by[task] ?? count(0));
}

const chosen = vi.fn(), picked = vi.fn(), refresh = vi.fn(async () => {});
function Step({ start = all, model = null as string | null, jobs = [] as JobInfo[], ...props }) {
  const [queue, setQueue] = useState(start);
  return <QueueStep dataset="people-v3" queue={queue} onQueue={(q) => { chosen(q); setQueue(q); }}
    model={model} onModel={picked} jobs={{ jobs, stale: false, refresh }} passes={0} {...props} />;
}
const option = (name: RegExp) => screen.findByRole("button", { name });

beforeEach(() => {
  vi.restoreAllMocks();
  chosen.mockReset(); picked.mockReset(); refresh.mockReset();
  counts({ all: count(8), model: count(5), unsure: count(2) });
  vi.spyOn(api, "listModels").mockResolvedValue([{ name: "a.pt", path: "a.pt" }, { name: "b.pt", path: "b.pt" }]);
  vi.spyOn(api, "startJob").mockResolvedValue({ id: 3, status: "queued" });
});

describe("QueueStep: which images", () => {
  it("offers what there is, with its count, and changes only that", async () => {
    render(<Step start={disputed} />);
    expect(await option(/all images 8 left/i)).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(await option(/questions 2 left/i));
    expect(chosen).toHaveBeenLastCalledWith({ task: "unsure", order: "disputed" });
    await userEvent.click(await option(/labelled by a model 5 left/i));
    expect(chosen).toHaveBeenLastCalledWith({ task: "model", order: "disputed" });
  });

  it("leaves out a queue with nothing in it", async () => {
    counts({ all: count(8) });
    render(<Step />);
    await option(/all images 8 left/i);
    expect(screen.queryByText("Questions")).toBeNull();
    expect(screen.queryByText("Labelled by a model")).toBeNull();
  });

  it("keeps a queue whose last images are on somebody's screen", async () => {
    counts({ all: count(0), unsure: count(0, { leased: 2 }) });
    render(<Step />);
    expect(await option(/questions 0 left, 2 open now/i)).toBeInTheDocument();
  });

  it("says so when everything is reviewed", async () => {
    counts({});
    render(<Step />);
    expect(await option(/all images 0 left nothing is left to review/i)).toBeInTheDocument();
  });

  it("goes back to all images, and says why, when the last session's queue is empty here", async () => {
    counts({ all: count(8) });
    render(<Step start={{ task: "unsure", order: "disputed" }} />);
    expect(await screen.findByText(/no questions are left in people-v3, so the queue is all images now/i)).toBeInTheDocument();
    expect(chosen).toHaveBeenCalledWith({ task: "all", order: "disputed" });
    await userEvent.click(await option(/by name/i));
    expect(screen.queryByText(/no questions are left/i)).toBeNull();
  });

  it("does not claim zero, or drop a queue, when the counts could not be fetched", async () => {
    vi.spyOn(api, "stats").mockRejectedValue(new Error("500"));
    render(<Step start={{ task: "model", order: "name" }} />);
    await waitFor(() => expect(screen.getAllByText("count unavailable")).toHaveLength(3));
    expect(chosen).not.toHaveBeenCalled();
  });

  it("shows the chosen queue at once, and says when the counts take long", async () => {
    vi.spyOn(api, "stats").mockReturnValue(new Promise(() => {}));
    render(<Step start={{ task: "model", order: "name" }} />);
    expect(await option(/labelled by a model …/i)).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText("Questions")).toBeNull();
    expect(screen.queryByText(/scanning/i)).toBeNull();
    expect(await screen.findByText(/scanning people-v3/i, undefined, { timeout: 3000 })).toBeInTheDocument();
  });
});

describe("QueueStep: disputed first", () => {
  const find = () => userEvent.click(screen.getByRole("button", { name: "Find disputed images" }));
  const picker = () => screen.findByLabelText(/model to find disputed images with/i);

  it("needs a pass of a model, which can be started here", async () => {
    render(<Step />);
    expect(screen.queryByRole("button", { name: /find disputed/i })).toBeNull();
    await userEvent.click(await option(/disputed first none/i));
    expect(screen.getByText(/nothing is disputed at the moment, so the images come by name/i)).toBeInTheDocument();
    await screen.findByRole("option", { name: "b.pt" });
    await userEvent.selectOptions(await picker(), "b.pt");
    await find();
    expect(api.startJob).toHaveBeenCalledWith("people-v3", "oracle", { model: "b.pt", mode: "a", threshold: 0.3 });
    expect(refresh).toHaveBeenCalled();
  });

  it("asks for a model first", async () => {
    render(<Step start={disputed} />);
    await find();
    expect(await screen.findByText(/choose a model first/i)).toBeInTheDocument();
    expect(api.startJob).not.toHaveBeenCalled();
    await screen.findByRole("option", { name: "a.pt" });
    await userEvent.selectOptions(await picker(), "a.pt");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([["the review's model", "a.pt", "a.pt"], ["none yet", null, ""], ["suggestions switched off", "", ""]])(
    "starts from %s", async (_name, model, value) => {
      render(<Step start={disputed} model={model} />);
      await screen.findByRole("option", { name: "b.pt" });
      expect(await picker()).toHaveValue(value);
      await userEvent.selectOptions(await picker(), "b.pt");
      expect(await picker()).toHaveValue("b.pt");
      // The review takes the model over, unless its suggestions were switched off on purpose.
      expect(picked.mock.calls).toEqual(model === "" ? [] : [["b.pt"]]);
    });

  it("follows a pass that anybody started, and says what it found", async () => {
    const cancel = vi.spyOn(api, "cancelJob").mockResolvedValue({ ok: true });
    const { rerender } = render(<Step start={disputed} jobs={[pass({ dataset: "other", id: 4 }), pass()]} />);
    expect(await option(/disputed first searching, 25%/i)).toBeInTheDocument();
    expect(screen.getByText("5 of 20 images · 25%")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /find disputed/i })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cancel).toHaveBeenCalledWith(3);
    counts({ all: count(8, { disputed: 7234 }) });
    rerender(<Step start={disputed} passes={1} jobs={[pass({ status: "done", result: { flagged: 7234, skipped: 0 } })]} />);
    expect(screen.getByText("Last run: 7,234 disputed images found")).toBeInTheDocument();
    expect(await option(/disputed first 7,234 left/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /find disputed/i })).toBeEnabled();
  });

  it("counts the disputed ones of the chosen queue", async () => {
    counts({ all: count(8, { disputed: 6 }), model: count(5, { disputed: 4 }) });
    render(<Step start={disputed} />);
    expect(await option(/disputed first 6 left/i)).toBeInTheDocument();
    await userEvent.click(await option(/labelled by a model/i));
    expect(await option(/disputed first 4 left/i)).toBeInTheDocument();
  });
});
