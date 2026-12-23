import { render, screen, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as api from "./api";
import { TaskStep } from "./TaskStep";

function setup(props = {}) {
  return render(<TaskStep dataset="people-v3" task={null} onTask={vi.fn()} {...props} />);
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe("TaskStep", () => {
  it("shows each task's remaining count", async () => {
    vi.spyOn(api, "stats").mockResolvedValue({ total: 10, done: 2, leased: 0, todo: 8 });
    setup();
    await waitFor(() => expect(screen.getAllByText("8 left")).toHaveLength(3));
    expect(screen.getByRole("button", { name: /review all/i })).toBeEnabled();
  });

  it("disables a task whose pool is genuinely empty", async () => {
    vi.spyOn(api, "stats").mockResolvedValue({ total: 10, done: 10, leased: 0, todo: 0 });
    setup();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /review all/i })).toBeDisabled());
    expect(screen.getAllByText("0 left")).toHaveLength(3);
  });

  it("leaves a task open while its last images are on somebody's screen", async () => {
    vi.spyOn(api, "stats").mockResolvedValue({ total: 10, done: 8, leased: 2, todo: 0 });
    setup();
    await waitFor(() => expect(screen.getAllByText("0 left, 2 open now")).toHaveLength(3));
    expect(screen.getByRole("button", { name: /review all/i })).toBeEnabled();
  });

  it("does not claim zero, or disable, when the count could not be fetched", async () => {
    vi.spyOn(api, "stats").mockRejectedValue(new Error("500"));
    setup();
    await waitFor(() => expect(screen.getAllByText("count unavailable")).toHaveLength(3));
    expect(screen.queryByText("0 left")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /review all/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /review bad/i })).toBeEnabled();
  });

  it("explains each task and shows which one is chosen", async () => {
    vi.spyOn(api, "stats").mockResolvedValue({ total: 0, done: 0, leased: 0, todo: 0 });
    setup({ task: "model" });
    const chosen = screen.getAllByRole("button", { pressed: true });
    expect(chosen).toHaveLength(1);
    expect(chosen[0]).toHaveTextContent(/labeled by a model/i);
    expect(chosen[0]).toHaveClass("sel");
    expect(await screen.findByText(/none yet: run the oracle in tools/i)).toBeInTheDocument();
  });

  it("says that a dataset is being scanned when the counts take long", async () => {
    vi.spyOn(api, "stats").mockReturnValue(new Promise(() => {}));
    setup();
    expect(screen.queryByText(/scanning/i)).toBeNull();
    expect(await screen.findByText(/scanning people-v3/i, undefined, { timeout: 3000 })).toBeInTheDocument();
  });
});
