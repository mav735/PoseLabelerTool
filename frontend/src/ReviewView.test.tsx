import { StrictMode } from "react";
import { afterEach, beforeAll, beforeEach, describe, it, expect, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ReviewView } from "./ReviewView";
import * as api from "./api";
import { ApiError } from "./api";
import type { Kpt, LabelPayload } from "./types";

type Leased = LabelPayload & { lease_id: number };

function payload(stem: string, more: Partial<Leased> = {}): Leased {
  return {
    stem, width: 640, height: 640, lease_id: Number(stem),
    instances: [{
      cx: 0.5, cy: 0.5, w: 0.1, h: 0.2, src: 0, kpts: Array.from({ length: 15 }, () => [0.5, 0.5, 2] as Kpt),
    }],
    ...more,
  };
}

/** Pictures load at once, unless `auto` is off: then the test settles them. */
const pictures = { auto: true, open: [] as FakeImage[] };
class FakeImage {
  onload = () => {};
  onerror = () => {};
  url = "";
  set src(url: string) {
    this.url = url;
    if (pictures.auto) queueMicrotask(() => this.onload());
    else pictures.open.push(this);
  }
}
const pictureOf = (stem: string) => pictures.open.filter((p) => p.url.includes(`/${stem}?`)).pop()!;

function later<T>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

beforeAll(() => { Object.assign(document.defaultView!, { PointerEvent: MouseEvent }); });
beforeEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  pictures.auto = true;
  pictures.open = [];
  vi.stubGlobal("Image", FakeImage);
  vi.spyOn(api, "getPred").mockResolvedValue([]);
  vi.spyOn(api, "heartbeat").mockResolvedValue({ ok: true });
  vi.spyOn(api, "release").mockResolvedValue({ ok: true });
  vi.spyOn(api, "releaseOnExit").mockReturnValue();
  vi.spyOn(api, "stats").mockResolvedValue({ total: 10, done: 3, todo: 7, leased: 0 });
  vi.spyOn(api, "submit").mockResolvedValue({ next: payload("200") });
});

/** Leaving the screen releases the lease a moment later. */
const settle = () => new Promise((f) => setTimeout(f, 5));
afterEach(async () => { vi.useRealTimers(); cleanup(); await settle(); });

async function open(first = payload("100"), props: Partial<Parameters<typeof ReviewView>[0]> = {}) {
  const on = { onExhausted: vi.fn(), onExit: vi.fn(), onUnauthorized: vi.fn() };
  const r = render(<ReviewView user={{ user_id: 1, username: "b" }} dataset="ds" task="all" first={first} {...on} {...props} />);
  await act(async () => {});
  return { ...on, unmount: r.unmount };
}

async function press(key: string, more = {}) {
  const code = /^[a-z]$/.test(key) ? "Key" + key.toUpperCase() : key;
  const e = new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true, ...more });
  await act(async () => { document.body.dispatchEvent(e); });
  return e;
}
const button = (name: RegExp) => screen.getByRole("button", { name });
const actions = () => vi.mocked(api.submit).mock.calls.map(([b]) => `${b.stem}:${b.action}`);

describe("ReviewView: actions", () => {
  it("k keeps and shows the next image", async () => {
    await open();
    await press("k");
    expect(api.submit).toHaveBeenCalledWith({ dataset: "ds", stem: "100", task: "all", user_id: 1, action: "keep" });
    expect(screen.getByText("200")).toBeInTheDocument();
  });

  it("does nothing before the picture is there, and then does", async () => {
    pictures.auto = false;
    await open();
    expect(screen.getByText(/loading the picture/i)).toBeInTheDocument();
    expect(button(/^Keep/)).toBeDisabled();
    await press("k"); await press("d"); await press("e");
    expect(api.submit).not.toHaveBeenCalled();
    expect(screen.queryByText("EDIT")).toBeNull();
    act(() => pictureOf("100").onload());
    await press("k");
    expect(actions()).toEqual(["100:keep"]);
  });

  it("says that a picture failed, blocks the actions, and loads it again", async () => {
    pictures.auto = false;
    await open();
    act(() => pictureOf("100").onerror());
    expect(screen.getByText(/could not be loaded/i)).toBeInTheDocument();
    await press("k");
    expect(api.submit).not.toHaveBeenCalled();
    fireEvent.click(button(/^Retry/));
    act(() => pictureOf("100").onload());
    expect(screen.queryByText(/could not be loaded/i)).toBeNull();
    await press("k");
    expect(actions()).toEqual(["100:keep"]);
  });

  it("ignores a late picture of the image before", async () => {
    await open();
    pictures.auto = false;
    await press("k");
    const first = pictures.open[0];
    vi.mocked(api.submit).mockResolvedValue({ next: payload("300") });
    act(() => first.onload());
    await press("k"); // now on 300, not loaded
    act(() => first.onload());
    expect(screen.getByText(/loading the picture/i)).toBeInTheDocument();
    await press("k");
    expect(actions()).toEqual(["100:keep", "200:keep"]);
  });

  it("leaves browser shortcuts and held keys alone", async () => {
    await open();
    for (const [key, mod] of [["c", "ctrlKey"], ["d", "ctrlKey"], ["d", "altKey"], ["k", "metaKey"]]) {
      expect((await press(key, { [mod]: true })).defaultPrevented).toBe(false);
    }
    await press("k", { repeat: true });
    expect(api.submit).not.toHaveBeenCalled();
  });

  it("works on another layout and after a click elsewhere", async () => {
    await open();
    fireEvent.click(button(/^PRED$/));
    fireEvent.click(button(/Player 1/));
    await press("л", { code: "KeyK" });
    expect(actions()).toEqual(["100:keep"]);
  });

  it("a double click acts once, however fast the next image is there", async () => {
    await open();
    await act(async () => { fireEvent.click(button(/^Drop/), { detail: 1 }); });
    expect(button(/^Drop/)).toBeEnabled();
    await act(async () => { fireEvent.click(button(/^Drop/), { detail: 2 }); });
    expect(actions()).toEqual(["100:drop"]);
  });

  it("two keys before the next render act on one image", async () => {
    await open();
    await act(async () => {
      for (const key of ["k", "d"]) document.body.dispatchEvent(new KeyboardEvent("keydown", { key, code: "Key" + key.toUpperCase(), bubbles: true }));
    });
    expect(actions()).toEqual(["100:keep"]);
  });

  it("a key right after the answer, before the next image is on the screen, does nothing", async () => {
    await open();
    await act(async () => { // nothing is rendered until this ends
      const key = (k: string) => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: k, code: "Key" + k.toUpperCase(), bubbles: true }));
      key("k");
      await settle();
      key("d"); key("e");
    });
    expect(actions()).toEqual(["100:keep"]);
    expect(screen.queryByText("EDIT")).toBeNull();
  });

  it("stays put and says why when an action fails; the message goes with the image", async () => {
    vi.mocked(api.submit).mockRejectedValueOnce(new ApiError("/api/submit", 0, ""));
    await open();
    await press("k");
    expect(screen.getByRole("alert")).toHaveTextContent("Action failed: The server did not answer.");
    expect(screen.getByText("100")).toBeInTheDocument();
    await press("k");
    expect(screen.getByText("200")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reports the end of the queue with what others hold, and keeps no lease", async () => {
    vi.mocked(api.submit).mockResolvedValue({ next: null, held: 2 });
    const { onExhausted, unmount } = await open();
    await press("d");
    expect(onExhausted).toHaveBeenCalledWith(2);
    unmount();
    await settle();
    expect(api.release).not.toHaveBeenCalled();
  });
});

describe("ReviewView: the editor", () => {
  it("saves what it was opened with", async () => {
    await open(payload("100", { instances: [{ ...payload("1").instances[0], src: 4 }] }));
    await press("e");
    await press("k"); // the review underneath is out of reach
    expect(document.querySelector(".review")).toHaveAttribute("inert");
    await press("Enter");
    expect(actions()).toEqual(["100:edit"]);
    const [body] = vi.mocked(api.submit).mock.calls[0];
    expect(body.instances).toEqual([{
      src: 4, box: [288, 256, 352, 384], kpts: Array.from({ length: 15 }, () => [320, 320, 2]),
    }]);
    expect(screen.queryByText("EDIT")).toBeNull();
    expect(screen.getByText("200")).toBeInTheDocument();
  });

  it("does not open while an action is running", async () => {
    const answer = later<{ next: Leased }>();
    vi.mocked(api.submit).mockReturnValue(answer.promise);
    await open();
    await press("k"); await press("e");
    expect(screen.queryByText("EDIT")).toBeNull();
    await act(async () => answer.resolve({ next: payload("200") }));
    expect(screen.queryByText("EDIT")).toBeNull();
  });

  it("stays open with the edits when a save fails", async () => {
    vi.mocked(api.submit).mockRejectedValue(new Error("boom"));
    await open();
    await press("e");
    await act(async () => { fireEvent.click(button(/^Save/)); });
    expect(screen.getByRole("alert")).toHaveTextContent(/save failed/i);
    expect(button(/^Save/)).toBeInTheDocument();
  });

  it("is frozen while it saves", async () => {
    vi.mocked(api.submit).mockReturnValue(later<{ next: Leased }>().promise);
    await open();
    await press("e"); await press("Enter"); await press("Escape"); await press("k");
    expect(screen.getByText("Saving…")).toBeInTheDocument();
    expect(actions()).toEqual(["100:edit"]);
  });
});

describe("ReviewView: predictions", () => {
  const one = [{ kpts: Array.from({ length: 15 }, () => [10, 10, 2] as Kpt) }];

  it("fetches them for the image and shows the count", async () => {
    vi.mocked(api.getPred).mockResolvedValue(one);
    await open(undefined, { model: "best.pt" });
    expect(screen.getByText("PRED(1)")).toBeInTheDocument();
  });

  it("ignores an answer for the image before", async () => {
    const slow = later<{ kpts: Kpt[] }[]>();
    vi.mocked(api.getPred).mockReturnValueOnce(slow.promise).mockResolvedValue([]);
    await open(undefined, { model: "best.pt" });
    expect(screen.getByText("PRED…")).toBeInTheDocument();
    await press("k");
    await act(async () => slow.resolve(one));
    expect(screen.getByText("PRED(0)")).toBeInTheDocument();
  });

  it("shows a failure with the reason, not as nobody found", async () => {
    vi.mocked(api.getPred).mockRejectedValueOnce(new ApiError("/api/pred", 500, "The model file is broken."));
    await open(undefined, { model: "best.pt" });
    expect(screen.getByText("PRED failed")).toBeInTheDocument();
    expect(screen.getByText("Prediction failed: The model file is broken.")).toBeInTheDocument();
    await act(async () => { fireEvent.click(button(/^Retry/)); });
    expect(screen.getByText("PRED(0)")).toBeInTheDocument();
  });
});

describe("ReviewView: the lease", () => {
  async function comeBack() {
    await act(async () => { window.dispatchEvent(new Event("pageshow")); });
  }

  it("asks at once when the page comes back, and blocks everything when the image is gone", async () => {
    vi.mocked(api.heartbeat).mockResolvedValue({ ok: false });
    vi.spyOn(api, "lease").mockResolvedValue(payload("300"));
    await open();
    await comeBack();
    expect(screen.getByRole("alert")).toHaveTextContent(/no longer hold this image/i);
    await press("k"); await press("e");
    expect(api.submit).not.toHaveBeenCalled();
    vi.mocked(api.heartbeat).mockResolvedValue({ ok: true });
    await act(async () => { fireEvent.click(button(/^Next image/)); });
    expect(screen.getByText("300")).toBeInTheDocument();
    expect(api.release).not.toHaveBeenCalled(); // it was not ours to give back
    await press("k");
    expect(actions()).toEqual(["300:keep"]);
  });

  it("beats every 30 s for the image that is open", async () => {
    vi.useFakeTimers();
    await open();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(vi.mocked(api.heartbeat).mock.calls).toEqual([[100], [100]]);
  });

  it("shows the server's sentence on 409 and moves on only on request", async () => {
    vi.mocked(api.submit).mockRejectedValue(new ApiError("/api/submit", 409, "anna is working on this image now"));
    vi.spyOn(api, "lease").mockResolvedValue({ stem: null, held: 1 });
    const { onExhausted } = await open();
    await press("e"); await press("Enter");
    expect(screen.getByRole("alert")).toHaveTextContent("anna is working on this image now");
    expect(screen.getByText("EDIT")).toBeInTheDocument();
    expect(onExhausted).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(button(/^Next image/)); });
    expect(onExhausted).toHaveBeenCalledWith(1);
  });

  it("goes to the login when the user is unknown", async () => {
    vi.mocked(api.submit).mockRejectedValue(new ApiError("/api/submit", 401, "unknown user"));
    const { onUnauthorized } = await open();
    await press("k");
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("releases on exit, before it says so", async () => {
    const { onExit, unmount } = await open();
    vi.mocked(api.release).mockImplementation(async () => { expect(onExit).not.toHaveBeenCalled(); return { ok: true }; });
    await act(async () => { fireEvent.click(button(/Exit/)); });
    expect(onExit).toHaveBeenCalledTimes(1);
    unmount();
    await settle();
    expect(vi.mocked(api.release).mock.calls).toEqual([[100]]);
  });

  it("keeps the lease through React's double mount in development", async () => {
    render(<StrictMode><ReviewView user={{ user_id: 1, username: "b" }} dataset="ds" task="all" first={payload("100")}
      onExhausted={() => {}} onExit={() => {}} onUnauthorized={() => {}} /></StrictMode>);
    await act(async () => { await settle(); });
    expect(api.release).not.toHaveBeenCalled();
  });

  it("releases when the page or the screen goes away", async () => {
    const { unmount } = await open();
    window.dispatchEvent(new Event("pagehide"));
    expect(api.releaseOnExit).toHaveBeenCalledWith(100);
    unmount();
    await waitFor(() => expect(api.release).toHaveBeenCalledWith(100));
  });
});

describe("ReviewView: undo", () => {
  beforeEach(() => { vi.spyOn(api, "undo").mockResolvedValue({ ...payload("100"), lease_id: 7, undone: "drop" }); });

  it("offers it after an action and reopens the image", async () => {
    await open();
    await press("d");
    expect(screen.getByText("Dropped 100")).toBeInTheDocument();
    await press("u");
    expect(api.undo).toHaveBeenCalledWith({ dataset: "ds", task: "all", user_id: 1, lease_id: 200 });
    expect(screen.getByText("100")).toBeInTheDocument();
    expect(screen.getByText("Undone: dropped 100")).toBeInTheDocument();
  });

  it("works with Ctrl+Z, also while the next picture still loads", async () => {
    await open();
    pictures.auto = false;
    await press("d"); await press("z", { ctrlKey: true });
    expect(api.undo).toHaveBeenCalledTimes(1);
  });

  it("says why it cannot, and stays", async () => {
    vi.mocked(api.undo).mockRejectedValue(new ApiError("/api/undo", 404, "nothing to undo"));
    await open();
    await press("u");
    expect(screen.getByRole("alert")).toHaveTextContent("nothing to undo");
    expect(button(/^Keep/)).toBeEnabled();
  });
});

describe("ReviewView: what the label file says", () => {
  it("shows unreadable rows, a trainer warning and why the image was flagged", async () => {
    await open(payload("100", {
      label_error: "row 2: 17 columns", label_warning: "a point outside the image",
      flag: { score: 0.618, reason: "iou=0.40 kd=0.310" },
    }));
    expect(screen.getByText(/row 2: 17 columns/)).toBeInTheDocument();
    expect(screen.getByText(/would skip this image: a point outside/)).toBeInTheDocument();
    expect(screen.getByText("flag 0.62 · iou=0.40 kd=0.310")).toBeInTheDocument();
  });

  it("lists the people and steps through them with Tab", async () => {
    await open();
    expect(screen.getByText("15/15")).toBeInTheDocument();
    await press("Tab");
    expect(button(/Player 1/)).toHaveAttribute("aria-pressed", "true");
  });

  it("v walks through the four views", async () => {
    await open();
    const active = () => document.querySelector(".view-control .active")!.textContent;
    const seen = [active()];
    for (let i = 0; i < 4; i++) { await press("v"); seen.push(active()); }
    expect(seen).toEqual(["GT", "PRED", "Both", "Image", "GT"]);
  });

  it("? opens the shortcuts and blocks the actions behind them", async () => {
    await open();
    await press("?", { code: "Slash", shiftKey: true });
    await press("k");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(api.submit).not.toHaveBeenCalled();
    await press("Escape");
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
