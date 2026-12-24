import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Tools } from "./Tools";
import * as api from "./api";
import { ApiError } from "./api";
import type { JobInfo } from "./types";

const job = (over: Partial<JobInfo> = {}): JobInfo =>
  ({ id: 7, dataset: "ds", type: "dedup", status: "running", processed: 5, total: 10, ...over });
const show = () => render(<Tools dataset="ds" onBack={vi.fn()} />);
const run = () => userEvent.click(screen.getByRole("button", { name: /run dedup/i }));
async function threshold(text: string) {
  const field = screen.getByLabelText("threshold");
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

  it("looks for duplicates and follows the job to its result", async () => {
    show();
    await screen.findByText("The trash is empty.");
    const list = vi.mocked(api.listJobs).mockResolvedValue([job()]);
    await run();
    expect(api.startJob).toHaveBeenCalledWith("ds", "dedup", { pool: "all", thresh: 3 });
    expect(await screen.findByText("5 of 10 images · 50%")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /run dedup/i })).toBeNull();
    list.mockResolvedValue([job({ status: "done", result: { pairs: 412, skipped: 3 } })]);
    expect(await screen.findByText(/412 pairs found, 3 skipped/, undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /run dedup/i })).toBeEnabled();
  });

  it("can look only among the disputed images", async () => {
    show();
    await userEvent.selectOptions(screen.getByLabelText("look in"), "disputed images");
    await run();
    expect(api.startJob).toHaveBeenCalledWith("ds", "dedup", { pool: "bad", thresh: 3 });
  });

  it("finds a running job again after leaving the screen, and only its own dataset's", async () => {
    vi.mocked(api.listJobs).mockResolvedValue([
      job({ id: 9, dataset: "other" }), job({ status: "queued", processed: 0, total: 0 })]);
    show();
    expect(await screen.findByText("Waiting for its turn…")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Cancel" })).toHaveLength(1);
  });

  it.each([
    ["no result that the server did not give", { status: "done" as const }, "Last run: finished"],
    ["the reason of a failure", { status: "error" as const, message: "disk full" }, "Failed: disk full"],
  ])("gives %s", async (_name, over, text) => {
    vi.mocked(api.listJobs).mockResolvedValue([job(over)]);
    show();
    expect(await screen.findByText(text)).toBeInTheDocument();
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

  it("accepts a comma in the threshold", async () => {
    show();
    await threshold("3,5");
    await run();
    expect(api.startJob).toHaveBeenCalledWith("ds", "dedup", { pool: "all", thresh: 3.5 });
  });

  it.each(["", "0", "-1", "abc", "300"])("refuses the threshold %j before sending it", async (text) => {
    show();
    await threshold(text);
    await run();
    expect(screen.getByText(/must be a number above 0 and at most 255/i)).toBeInTheDocument();
    expect(api.startJob).not.toHaveBeenCalled();
    await threshold("3");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows why a start was refused", async () => {
    vi.mocked(api.startJob).mockRejectedValue(new ApiError("/api/jobs", 404, "dataset not ready"));
    show();
    await run();
    expect(await screen.findByText("Could not start: dataset not ready")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: /run dedup/i })).toBeEnabled());
  });

  it("shows the job somebody else has just started instead of a refusal", async () => {
    show();
    await screen.findByText("The trash is empty.");
    vi.mocked(api.listJobs).mockResolvedValue([job()]);
    vi.mocked(api.startJob).mockRejectedValue(new ApiError("/api/jobs", 409, "already running for this dataset"));
    await run();
    expect(await screen.findByText("5 of 10 images · 50%")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
