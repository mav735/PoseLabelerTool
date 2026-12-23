import { act, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "./api";
import { useJobs, useSlow } from "./hooks";
import type { JobInfo } from "./types";

const job = (over: Partial<JobInfo> = {}): JobInfo =>
  ({ id: 1, dataset: "ds", type: "sync", status: "running", processed: 1, total: 4, ...over });
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => { vi.restoreAllMocks(); vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());

describe("useJobs", () => {
  it("finds a job that was started before the screen was opened, and follows it to the end", async () => {
    const list = vi.spyOn(api, "listJobs").mockResolvedValue([job()]);
    const onFinish = vi.fn();
    const { result } = renderHook(() => useJobs(onFinish));
    await wait(0);
    expect(result.current.jobs[0].processed).toBe(1);
    list.mockResolvedValue([job({ status: "done", processed: 4 })]);
    await wait(1500);
    expect(result.current.jobs[0].status).toBe("done");
    expect(onFinish).toHaveBeenCalledTimes(1);
    await wait(60_000);
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it("does not report jobs that had ended before the screen was opened", async () => {
    vi.spyOn(api, "listJobs").mockResolvedValue([job({ status: "error" })]);
    const onFinish = vi.fn();
    renderHook(() => useJobs(onFinish));
    await wait(30_000);
    expect(onFinish).not.toHaveBeenCalled();
  });

  it("reports a job so short that it was never seen running", async () => {
    const list = vi.spyOn(api, "listJobs").mockResolvedValue([]);
    const onFinish = vi.fn();
    const { result } = renderHook(() => useJobs(onFinish));
    await wait(0);
    list.mockResolvedValue([job({ status: "done" })]);
    await act(() => result.current.refresh());
    expect(onFinish).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }));
  });

  it("keeps the last answer and goes on asking when a poll fails", async () => {
    const list = vi.spyOn(api, "listJobs").mockResolvedValueOnce([job()])
      .mockRejectedValueOnce(new api.ApiError("/api/jobs", 0, ""))
      .mockResolvedValue([job({ processed: 3 })]);
    const { result } = renderHook(() => useJobs());
    await wait(0);
    await wait(1500);
    expect(result.current.stale).toBe(true);
    expect(result.current.jobs[0].processed).toBe(1);
    await wait(1500);
    expect(result.current.stale).toBe(false);
    expect(result.current.jobs[0].processed).toBe(3);
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("slows down when nothing runs and stops on unmount", async () => {
    const list = vi.spyOn(api, "listJobs").mockResolvedValue([]);
    const { unmount } = renderHook(() => useJobs());
    await wait(9_000);
    expect(list).toHaveBeenCalledTimes(1);
    await wait(1_500);
    expect(list).toHaveBeenCalledTimes(2);
    unmount();
    await wait(60_000);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("ignores an answer that a newer one has overtaken", async () => {
    let answerFirst: (j: JobInfo[]) => void = () => {};
    vi.spyOn(api, "listJobs")
      .mockImplementationOnce(() => new Promise((r) => { answerFirst = r; }))
      .mockResolvedValue([job({ status: "done" })]);
    const { result } = renderHook(() => useJobs());
    await act(() => result.current.refresh());
    await act(async () => answerFirst([job()]));
    expect(result.current.jobs[0].status).toBe("done");
  });
});

describe("useSlow", () => {
  function Probe({ busy }: { busy: boolean }) { return <>{useSlow(busy) ? "slow" : "quiet"}</>; }
  it("speaks up only after a while, and stops with the work", async () => {
    const { rerender } = render(<Probe busy />);
    await wait(1400);
    expect(screen.getByText("quiet")).toBeInTheDocument();
    await wait(200);
    expect(screen.getByText("slow")).toBeInTheDocument();
    rerender(<Probe busy={false} />);
    expect(screen.getByText("quiet")).toBeInTheDocument();
  });
});
