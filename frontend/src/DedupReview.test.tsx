import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DedupReview } from "./DedupReview";
import * as api from "./api";
import { ApiError, type DedupPair } from "./api";

const first: DedupPair = { id: 1, keeper: "100", dup: "200", diff: 1.234, remaining: 2 };
const second: DedupPair = { id: 2, keeper: "100", dup: "300", diff: 0.5, remaining: 1 };
const none: DedupPair = { id: null };

function queue(...pairs: DedupPair[]) {
  return vi.spyOn(api, "dedupNext").mockImplementation(async () => pairs.shift() ?? none);
}
function show(props = {}) {
  return render(<DedupReview dataset="ds" user={{ user_id: 1, username: "b" }}
                             onBack={vi.fn()} onUnauthorized={vi.fn()} {...props} />);
}
/** jsdom loads no pictures, so the tests decide when each one arrives. */
async function arrive(...stems: string[]) {
  for (const stem of stems) fireEvent.load(await screen.findByAltText(new RegExp(`${stem}$`)));
}
const press = (key: string, over = {}) => fireEvent.keyDown(window, { key, code: `Key${key.toUpperCase()}`, ...over });
const button = (name: RegExp) => screen.getByRole("button", { name });

describe("DedupReview", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(api, "getLabel").mockImplementation(async (_ds, stem) =>
      ({ stem, width: 4, height: 4, instances: stem === "100" ? [] : [{ cx: 0, cy: 0, w: 1, h: 1, kpts: [] }] }));
    vi.spyOn(api, "dedupResolve").mockResolvedValue({ ok: true, deleted: "200" });
    vi.spyOn(api, "dedupRelease").mockResolvedValue({ ok: true });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("shows a pair, deletes the duplicate and goes on until there is nothing left", async () => {
    queue(first);
    show();
    await arrive("100", "200");
    expect(screen.getByText("2 pairs left")).toBeInTheDocument();
    expect(await screen.findByText("1 person")).toBeInTheDocument();
    expect(screen.getByText("no people labeled")).toBeInTheDocument();
    await waitFor(() => expect(button(/delete duplicate/i)).toBeEnabled());
    await userEvent.click(button(/delete duplicate/i));
    expect(api.dedupResolve).toHaveBeenCalledWith(1, 1, "delete");
    expect(await screen.findByText(/no duplicates left/i)).toBeInTheDocument();
    expect(screen.getByText(/deleted 200\. you can restore it/i)).toBeInTheDocument();
  });

  it("does not claim a deletion when the image was gone already", async () => {
    vi.mocked(api.dedupResolve).mockResolvedValue({ ok: true, deleted: null });
    queue(first);
    show();
    await arrive("100", "200");
    await waitFor(() => expect(button(/delete duplicate/i)).toBeEnabled());
    await userEvent.click(button(/delete duplicate/i));
    expect(await screen.findByText(/nothing was deleted/i)).toBeInTheDocument();
  });

  it.each([["d", "delete"], ["a", "delete_keeper"], ["k", "keep"]])("maps %s to %s", async (key, action) => {
    queue(first);
    show();
    await arrive("100", "200");
    await waitFor(() => expect(button(/keep both/i)).toBeEnabled());
    press(key, { ctrlKey: true });
    press(key, { repeat: true });
    expect(api.dedupResolve).not.toHaveBeenCalled();
    press(key);
    expect(api.dedupResolve).toHaveBeenCalledWith(1, 1, action);
    await screen.findByText(/no duplicates left/i);
  });

  it("does nothing until both pictures of this pair are on screen", async () => {
    queue(first, second);
    show();
    await arrive("100");
    press("d");
    expect(button(/keep both/i)).toBeDisabled();
    await arrive("200");
    await waitFor(() => expect(button(/keep both/i)).toBeEnabled());
    press("k");
    // The next pair has a picture in common, and still starts from empty frames.
    await screen.findByAltText("Duplicate 300");
    expect(button(/keep both/i)).toBeDisabled();
    press("d");
    await arrive("300");
    press("d");
    expect(vi.mocked(api.dedupResolve).mock.calls).toEqual([[1, 1, "keep"]]);
  });

  it("waits for the labels too", async () => {
    queue(first);
    vi.mocked(api.getLabel).mockReturnValue(new Promise(() => {}));
    show();
    await arrive("100", "200");
    press("d");
    expect(api.dedupResolve).not.toHaveBeenCalled();
  });

  it("stays on the pair and says why when a decision is not saved", async () => {
    const next = queue(first);
    vi.mocked(api.dedupResolve).mockRejectedValue(new ApiError("/x", 409, "ben is working on this image now"));
    show();
    await arrive("100", "200");
    await waitFor(() => expect(button(/keep both/i)).toBeEnabled());
    press("d");
    expect(await screen.findByText("Not saved: ben is working on this image now")).toBeInTheDocument();
    expect(screen.getByAltText("Duplicate 200")).toBeInTheDocument();
    expect(next).toHaveBeenCalledTimes(1);
    expect(button(/keep both/i)).toBeEnabled();
  });

  it("tells a failed load from an empty list", async () => {
    vi.spyOn(api, "dedupNext").mockRejectedValueOnce(new ApiError("/x", 500, "")).mockResolvedValue(none);
    show();
    expect(await screen.findByText(/could not load the next pair/i)).toBeInTheDocument();
    expect(screen.queryByText(/no duplicates left/i)).toBeNull();
    await userEvent.click(button(/retry/i));
    expect(await screen.findByText(/no duplicates left/i)).toBeInTheDocument();
  });

  it("offers a way on when a picture cannot be loaded, but never a delete", async () => {
    queue(first);
    show();
    await arrive("100");
    fireEvent.error(await screen.findByAltText("Duplicate 200"));
    expect(await screen.findByText("This picture could not be loaded.")).toBeInTheDocument();
    press("d");
    press("k");
    expect(api.dedupResolve).not.toHaveBeenCalled();
    await userEvent.click(button(/^retry$/i));
    await arrive("200");
    await waitFor(() => expect(button(/keep both/i)).toBeEnabled());
  });

  it("swaps the pictures while Space is held, and decides nothing meanwhile", async () => {
    queue(first);
    const { container } = show();
    await arrive("100", "200");
    await waitFor(() => expect(button(/keep both/i)).toBeEnabled());
    const swapped = () => container.querySelector(".swapped") !== null;
    fireEvent.keyDown(window, { key: " ", code: "Space" });
    expect(swapped()).toBe(true);
    press("d");
    expect(api.dedupResolve).not.toHaveBeenCalled();
    await waitFor(() => expect(swapped()).toBe(false));      // it blinks by itself
    await waitFor(() => expect(swapped()).toBe(true));
    fireEvent.keyUp(window, { key: " ", code: "Space" });
    expect(swapped()).toBe(false);
    expect(button(/keep both/i)).toBeEnabled();
  });

  it("shows which picture was already reviewed, if the server says so", async () => {
    queue({ ...first, keeper_approved: false, dup_approved: true });
    show();
    expect(await screen.findByText("reviewed")).toBeInTheDocument();
    expect(screen.getByText("not reviewed")).toBeInTheDocument();
  });

  it("gives the pair back on leaving, and on closing the page", async () => {
    const beacon = vi.spyOn(api, "dedupReleaseOnExit").mockReturnValue();
    queue(first);
    const { unmount } = show();
    await screen.findByAltText("Duplicate 200");
    fireEvent(window, new Event("pagehide"));
    expect(beacon).toHaveBeenCalledWith(1, 1);
    unmount();
    expect(api.dedupRelease).toHaveBeenCalledWith(1, 1);
  });

  it("gives back a pair that arrives after the user has left", async () => {
    let answer: (p: DedupPair) => void = () => {};
    vi.spyOn(api, "dedupNext").mockReturnValue(new Promise((r) => { answer = r; }));
    const { unmount } = show();
    unmount();
    expect(api.dedupRelease).not.toHaveBeenCalled();
    await act(async () => answer(first));
    expect(api.dedupRelease).toHaveBeenCalledWith(1, 1);
  });

  it("does not release a pair whose decision is still being saved", async () => {
    queue(first);
    vi.mocked(api.dedupResolve).mockReturnValue(new Promise(() => {}));
    const { unmount } = show();
    await arrive("100", "200");
    await waitFor(() => expect(button(/keep both/i)).toBeEnabled());
    press("d");
    unmount();
    expect(api.dedupRelease).not.toHaveBeenCalled();
  });

  it("goes to the login when the server does not know the user", async () => {
    vi.spyOn(api, "dedupNext").mockRejectedValue(new ApiError("/x", 401, "unknown user"));
    const onUnauthorized = vi.fn();
    show({ onUnauthorized });
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});
