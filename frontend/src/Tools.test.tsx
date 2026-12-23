import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Tools } from "./Tools";
import * as api from "./api";
import { ApiError } from "./api";
import type { JobInfo } from "./types";

const job = (over: Partial<JobInfo> = {}): JobInfo =>
  ({ id: 7, dataset: "ds", type: "oracle", status: "running", processed: 5, total: 10, ...over });
const show = (model = "best.pt") => render(<Tools dataset="ds" model={model} onBack={vi.fn()} />);
const run = (name: RegExp) => userEvent.click(screen.getByRole("button", { name }));
async function threshold(i: number, text: string) {
  const field = screen.getAllByLabelText("threshold")[i];
  await userEvent.clear(field);
  if (text) await userEvent.type(field, text);
}

describe("Tools", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(api, "trashList").mockResolvedValue({ stems: [] });
    vi.spyOn(api, "listJobs").mockResolvedValue([]);
    vi.spyOn(api, "startJob").mockResolvedValue({ id: 7, status: "queued" });
  });

  it("runs the oracle and follows it to its result", async () => {
    show();
    await screen.findByText("The trash is empty.");
    const list = vi.mocked(api.listJobs).mockResolvedValue([job()]);
    await run(/run oracle/i);
    expect(api.startJob).toHaveBeenCalledWith("ds", "oracle", { model: "best.pt", mode: "a", threshold: 0.3 });
    expect(await screen.findByText("5 of 10 images · 50%")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /run oracle/i })).toBeNull();
    list.mockResolvedValue([job({ status: "done", result: { flagged: 412, skipped: 3 } })]);
    expect(await screen.findByText(/412 images flagged, 3 skipped/, undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /run oracle/i })).toBeEnabled();
  });

  it("finds a running job again after leaving the screen, and only its own dataset's", async () => {
    vi.mocked(api.listJobs).mockResolvedValue([
      job({ id: 9, dataset: "other", type: "dedup" }), job({ type: "dedup", status: "queued", processed: 0, total: 0 })]);
    show();
    expect(await screen.findByText("Waiting for its turn…")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Cancel" })).toHaveLength(1);
  });

  it("does not make up a result that the server did not give", async () => {
    vi.mocked(api.listJobs).mockResolvedValue([job({ status: "done" })]);
    show();
    expect(await screen.findByText("Last run: finished")).toBeInTheDocument();
  });

  it("gives the reason of a failure", async () => {
    vi.mocked(api.listJobs).mockResolvedValue([job({ status: "error", message: "CUDA out of memory" })]);
    show();
    expect(await screen.findByText("Failed: CUDA out of memory")).toBeInTheDocument();
  });

  it("cancels a job", async () => {
    const list = vi.mocked(api.listJobs).mockResolvedValue([job()]);
    vi.spyOn(api, "cancelJob").mockImplementation(async () => {
      list.mockResolvedValue([job({ status: "canceled" })]);
      return { ok: true };
    });
    show();
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(api.cancelJob).toHaveBeenCalledWith(7);
    expect(await screen.findByText("Canceled.")).toBeInTheDocument();
  });

  it("accepts a comma in the thresholds", async () => {
    show();
    await threshold(0, "0,45");
    await run(/run oracle/i);
    expect(api.startJob).toHaveBeenCalledWith("ds", "oracle", expect.objectContaining({ threshold: 0.45 }));
    await threshold(1, "3,5");
    await run(/run dedup/i);
    expect(api.startJob).toHaveBeenCalledWith("ds", "dedup", { pool: "all", thresh: 3.5 });
  });

  it.each(["", "0", "-1", "abc", "1.5"])("refuses the oracle threshold %j before sending it", async (text) => {
    show();
    await threshold(0, text);
    await run(/run oracle/i);
    expect(screen.getByText(/must be a number above 0 and at most 1/i)).toBeInTheDocument();
    expect(api.startJob).not.toHaveBeenCalled();
  });

  it("allows more than 1 when comparing the worst keypoint", async () => {
    show();
    await userEvent.selectOptions(screen.getByLabelText("compare by"), "b");
    await threshold(0, "1.5");
    await run(/run oracle/i);
    expect(api.startJob).toHaveBeenCalledWith("ds", "oracle", expect.objectContaining({ mode: "b", threshold: 1.5 }));
  });

  it("explains why the oracle needs a model", async () => {
    show("");
    expect(screen.getByRole("button", { name: /run oracle/i })).toBeDisabled();
    expect(screen.getByText(/needs a model.*step 2/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /run dedup/i })).toBeEnabled();
  });

  it("shows why a start was refused", async () => {
    vi.mocked(api.startJob).mockRejectedValue(new ApiError("/api/jobs", 409, "an oracle run is already in progress"));
    show();
    await run(/run oracle/i);
    expect(await screen.findByText("Could not start: an oracle run is already in progress")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: /run oracle/i })).toBeEnabled());
  });
});
