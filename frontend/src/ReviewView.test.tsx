import { StrictMode } from "react";
import { afterEach, beforeAll, beforeEach, describe, it, expect, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ReviewView } from "./ReviewView";
import * as api from "./api";
import { ApiError, type Leased } from "./api";
import type { Kpt, PredPerson } from "./types";

function payload(stem: string, more: Partial<Leased> = {}): Leased {
  return {
    stem, width: 640, height: 640, lease_id: Number(stem), version: `v${stem}`,
    instances: [{
      cx: 0.5, cy: 0.5, w: 0.1, h: 0.2, src: 0, kpts: Array.from({ length: 15 }, () => [0.5, 0.5, 2] as Kpt),
    }],
    ...more,
  };
}

/** The model's version of the person in `payload`: the first `moved` points are elsewhere. */
function seen(moved = 0, dx = 0, conf = 0.9): PredPerson {
  return {
    conf, box: [288 + dx, 256, 352 + dx, 384],
    kpts: Array.from({ length: 15 }, (_, k) => [320 + dx + (k < moved ? 20 : 0), 320, 2] as Kpt),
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

// No layout in jsdom: a 640 x 640 canvas shows the 640 x 640 image at 1:1.
const size = { configurable: true, get: () => 640 };
beforeAll(() => {
  Object.assign(document.defaultView!, { PointerEvent: MouseEvent });
  Object.defineProperty(HTMLCanvasElement.prototype, "clientWidth", size);
  Object.defineProperty(HTMLCanvasElement.prototype, "clientHeight", size);
});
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
  vi.spyOn(api, "stats").mockResolvedValue({ total: 10, done: 3, todo: 7, leased: 0, unsure: 4, disputed: 0 });
  vi.spyOn(api, "listModels").mockResolvedValue([{ name: "a.pt", path: "a.pt" }, { name: "b.pt", path: "b.pt" }]);
  vi.spyOn(api, "submit").mockResolvedValue({ next: payload("200") });
});

/** Leaving the screen releases the lease a moment later. */
const settle = () => new Promise((f) => setTimeout(f, 5));
afterEach(async () => { vi.useRealTimers(); cleanup(); await settle(); });

const ALL = { task: "all", order: "name" } as const;
async function open(first = payload("100"), props: Partial<Parameters<typeof ReviewView>[0]> = {}) {
  const on = { onModel: vi.fn(), onExhausted: vi.fn(), onExit: vi.fn(), onUnauthorized: vi.fn() };
  const ui = (more = {}) => (
    <ReviewView user={{ user_id: 1, username: "b" }} dataset="ds" queue={ALL} first={first} model="" {...on} {...props} {...more} />
  );
  const r = render(ui());
  await act(async () => {});
  return { ...on, unmount: r.unmount, update: (more: object) => act(async () => r.rerender(ui(more))) };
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
    expect(api.submit).toHaveBeenCalledWith({
      dataset: "ds", stem: "100", task: "all", order: "name", user_id: 1, action: "keep", version: "v100",
    });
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
    await act(async () => pictureOf("100").onload());
    await press("k");
    expect(actions()).toEqual(["100:keep"]);
  });

  it("says that a picture failed, blocks the actions, and loads it again", async () => {
    pictures.auto = false;
    await open();
    await act(async () => pictureOf("100").onerror());
    expect(screen.getByText(/could not be loaded/i)).toBeInTheDocument();
    await press("k");
    expect(api.submit).not.toHaveBeenCalled();
    fireEvent.click(button(/^Retry/));
    await act(async () => pictureOf("100").onload());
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
    await act(async () => first.onload());
    await press("k"); // now on 300, not loaded
    await act(async () => first.onload());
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
    fireEvent.click(button(/^Labels$/));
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

describe("ReviewView: suggestions", () => {
  const model = { model: "a.pt" };
  const answer = (...people: PredPerson[]) => vi.mocked(api.getPred).mockResolvedValue(people);
  const canvas = () => document.querySelector("canvas")!;
  const at = (x: number, y: number) => ({ clientX: x, clientY: y, button: 0, pointerId: 1 });
  const sent = () => vi.mocked(api.submit).mock.calls[0][0].instances!;
  async function click(x: number, y: number, to = [x, y]) {
    await act(async () => {
      fireEvent.pointerDown(canvas(), at(x, y));
      fireEvent.pointerMove(canvas(), at(to[0], to[1]));
      fireEvent.pointerUp(canvas(), at(to[0], to[1]));
    });
  }

  it("P opens the editor with the points taken, and Enter saves them", async () => {
    answer(seen(3));
    await open(undefined, model);
    expect(screen.getByText("3 points differ")).toBeInTheDocument();
    await press("p");
    expect(screen.getByText("EDIT")).toBeInTheDocument();
    expect(api.submit).not.toHaveBeenCalled();
    await press("Enter");
    expect(actions()).toEqual(["100:edit"]);
    expect(sent()).toMatchObject([{ src: 0 }]);
    expect(sent()[0].kpts.map((k) => k[0])).toEqual([340, 340, 340, ...Array(12).fill(320)]);
  });

  it("Ctrl+Z in the editor takes it back, and Esc leaves without a question", async () => {
    answer(seen(3));
    await open(undefined, model);
    await press("p"); await press("z", { ctrlKey: true }); await press("Escape");
    expect(screen.queryByText("EDIT")).toBeNull();
    expect(api.submit).not.toHaveBeenCalled();
    await press("k");
    expect(actions()).toEqual(["100:keep"]);
  });

  it("Shift+P takes everybody at once; the ones nobody touched are sent as they were", async () => {
    answer(seen(), seen(0, 200));
    await open(undefined, model);
    await press("p", { shiftKey: true });
    await press("Enter");
    expect(sent().map((i) => i.src)).toEqual([0, null]);
    expect(sent()[0]).toEqual({ src: 0, box: [288, 256, 352, 384], kpts: Array.from({ length: 15 }, () => [320, 320, 2]) });
    expect(sent()[1].box).toEqual([488, 256, 552, 384]);
  });

  it("P before the answer says so, and works once it is there", async () => {
    const slow = later<PredPerson[]>();
    vi.mocked(api.getPred).mockReturnValue(slow.promise);
    await open(undefined, model);
    await press("p");
    expect(screen.getByText("The model is still looking at this picture.")).toBeInTheDocument();
    expect(screen.queryByText("EDIT")).toBeNull();
    await act(async () => slow.resolve([seen(3)]));
    expect(screen.queryByText("The model is still looking at this picture.")).toBeNull();
    await press("p");
    expect(screen.getByText("EDIT")).toBeInTheDocument();
  });

  it("P says why when there is nothing to take, or no model", async () => {
    answer(seen());
    const { update } = await open(undefined, model);
    await press("p");
    expect(screen.getByText("The model has nothing more to suggest.")).toBeInTheDocument();
    await update({ model: "" });
    expect(screen.queryByText("The model has nothing more to suggest.")).toBeNull();
    await press("p");
    expect(screen.getByText("No model is chosen, so nothing is suggested.")).toBeInTheDocument();
  });

  it("a click on the model's point takes that one; a drag from there moves the picture", async () => {
    answer(seen(3));
    await open(undefined, model);
    await click(340, 320, [370, 350]);
    expect(screen.queryByText("EDIT")).toBeNull();
    await click(342, 320);
    await press("Enter");
    expect(sent()[0].kpts.filter((k) => k[0] === 340)).toHaveLength(1);
  });

  it("a click on an extra person adds them, but not when only the labels are shown", async () => {
    answer(seen(), seen(0, 200));
    await open(undefined, model);
    await press("v");
    await click(520, 320);
    expect(screen.queryByText("EDIT")).toBeNull();
    await press("v"); await press("v");
    await click(520, 320);
    expect(screen.getByText("Player 2 added")).toBeInTheDocument();
  });

  it("K keeps the labels, whatever is suggested", async () => {
    answer(seen(9));
    await open(undefined, model);
    await press("k");
    expect(api.submit).toHaveBeenCalledWith({
      dataset: "ds", stem: "100", task: "all", order: "name", user_id: 1, action: "keep", version: "v100",
    });
  });

  it("ignores an answer for the image before", async () => {
    const slow = later<PredPerson[]>();
    vi.mocked(api.getPred).mockReturnValueOnce(slow.promise).mockResolvedValue([]);
    await open(undefined, model);
    await press("k");
    await act(async () => slow.resolve([seen(3)]));
    expect(screen.getByText("The model found nobody")).toBeInTheDocument();
  });

  it("shows a failure with the reason, not as nobody found", async () => {
    vi.mocked(api.getPred).mockRejectedValueOnce(new ApiError("/api/pred", 500, "The model file is broken."));
    await open(undefined, model);
    expect(screen.getByText("No suggestions: The model file is broken.")).toBeInTheDocument();
    await act(async () => { fireEvent.click(button(/^Retry/)); });
    expect(screen.getByText("The model found nobody")).toBeInTheDocument();
  });

  it("shows the model alone while M is held", async () => {
    answer(seen());
    await open(undefined, model);
    await press("m"); await press("m", { repeat: true });
    expect(screen.getByText("What the model sees")).toBeInTheDocument();
    act(() => { window.dispatchEvent(new Event("blur")); });
    expect(screen.queryByText("What the model sees")).toBeNull();
  });

  it("the model can be changed on the way, in the editor too", async () => {
    answer(seen(3));
    const { onModel, update } = await open(undefined, model);
    await press("p");
    const picker = [...document.querySelectorAll<HTMLSelectElement>(".model-picker")].pop()!;
    await act(async () => { fireEvent.change(picker, { target: { value: "b.pt" } }); });
    expect(onModel).toHaveBeenCalledWith("b.pt");
    answer();
    await update({ model: "b.pt" });
    expect(screen.getByText("EDIT")).toBeInTheDocument();
    await press("Enter");
    expect(sent()[0].kpts.filter((k) => k[0] === 340)).toHaveLength(3);
  });
});

describe("ReviewView: the next image in advance", () => {
  const ahead = (stem: string) => ({ stem, width: 640, height: 640 });

  it("fetches picture and prediction after those of this image, and shows them at once", async () => {
    pictures.auto = false;
    const slow = later<PredPerson[]>();
    vi.mocked(api.getPred).mockReturnValueOnce(slow.promise).mockResolvedValue([]);
    vi.mocked(api.submit).mockResolvedValue({ next: payload("200") });
    await open(payload("100", { ahead: ahead("200") }), { model: "a.pt" });
    const asked = () => vi.mocked(api.getPred).mock.calls.map(([, stem]) => stem);
    expect(pictureOf("200")).toBeUndefined();
    await act(async () => pictureOf("100").onload());
    await act(async () => pictureOf("200").onload());
    expect(asked()).toEqual(["100"]);
    await act(async () => slow.resolve([]));
    expect(asked()).toEqual(["100", "200"]);
    await press("k");
    expect(screen.queryByText(/loading the picture/i)).toBeNull();
    expect(button(/^Keep/)).toBeEnabled();
    expect(asked()).toEqual(["100", "200"]);
  });

  it("shows what the server says, also when it is another one", async () => {
    vi.mocked(api.submit).mockResolvedValue({ next: payload("300") });
    await open(payload("100", { ahead: ahead("200") }), { model: "a.pt" });
    pictures.auto = false;
    await press("k");
    expect(screen.getByText("300")).toBeInTheDocument();
    expect(screen.getByText(/loading the picture/i)).toBeInTheDocument();
  });
});

describe("ReviewView: not sure", () => {
  const field = () => screen.getByRole("textbox");
  const key = (k: string, more = {}) => act(async () => { fireEvent.keyDown(field(), { key: k, ...more }); });

  it("Q asks, Enter sends the question and goes on", async () => {
    await open();
    await press("q");
    expect(field()).toHaveFocus();
    fireEvent.change(field(), { target: { value: " is this a scarecrow? " } });
    await key("k"); // a letter, not Keep
    await key("Enter");
    expect(api.submit).toHaveBeenCalledWith({
      dataset: "ds", stem: "100", task: "all", order: "name", user_id: 1, action: "unsure", version: "v100",
      comment: "is this a scarecrow?",
    });
    expect(screen.getByText("Set aside 100")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("works without words; Esc closes without sending", async () => {
    await open();
    await press("q"); await key("Escape");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(api.submit).not.toHaveBeenCalled();
    await press("q"); await key("Enter", { shiftKey: true }); await key("Enter");
    expect(vi.mocked(api.submit).mock.calls[0][0]).not.toHaveProperty("comment");
    expect(actions()).toEqual(["100:unsure"]);
  });

  it("closes with Esc after a click on the picture, too", async () => {
    await open();
    await press("q");
    field().blur();
    await press("Escape");
    expect(screen.queryByRole("textbox")).toBeNull();
    await press("k");
    expect(actions()).toEqual(["100:keep"]);
  });

  it("keeps the question when it could not be sent", async () => {
    vi.mocked(api.submit).mockRejectedValue(new ApiError("/api/submit", 0, ""));
    await open();
    await press("q");
    fireEvent.change(field(), { target: { value: "what is this" } });
    await key("Enter");
    expect(screen.getByRole("alert")).toHaveTextContent("The server did not answer.");
    expect(field()).toHaveValue("what is this");
  });

  it("ends when nothing is left but the question just asked, and holds it no longer", async () => {
    vi.mocked(api.submit).mockResolvedValue({ next: payload("100", { lease_id: 101 }) });
    const { onExhausted } = await open(undefined, { queue: { task: "unsure", order: "name" } });
    await press("q"); await key("Enter");
    expect(onExhausted).toHaveBeenCalledWith(0, true);
    expect(vi.mocked(api.release).mock.calls).toEqual([[101]]);
  });

  it("shows the question of somebody else", async () => {
    const question = { user: "anna", text: "is this a scarecrow?", at: "2026-12-24T10:00:00Z" };
    await open(payload("100", { question }), { queue: { task: "unsure", order: "name" } });
    expect(screen.getByText("anna is not sure: is this a scarecrow?")).toBeInTheDocument();
    expect(screen.getByText("4 with a question")).toBeInTheDocument();
    cleanup();
    await open(payload("100", { question: { ...question, text: "" } }));
    expect(screen.getByText("anna is not sure about this image.")).toBeInTheDocument();
  });
});

describe("ReviewView: one image from the gallery", () => {
  const gallery = { queue: null };

  it("an action leads back, and says what was done", async () => {
    vi.mocked(api.submit).mockResolvedValue({ next: null });
    const { onExit, onExhausted, unmount } = await open(undefined, gallery);
    expect(document.querySelector(".progress-block")).toBeNull();
    expect(api.stats).not.toHaveBeenCalled();
    await press("e"); await press("Enter");
    expect(vi.mocked(api.submit).mock.calls[0][0]).not.toHaveProperty("task");
    expect(onExit).toHaveBeenCalledWith("Saved 100");
    expect(onExhausted).not.toHaveBeenCalled();
    unmount();
    await settle();
    expect(api.release).not.toHaveBeenCalled();
  });

  it("a save without an answer that is refused the second time probably worked", async () => {
    vi.mocked(api.submit).mockRejectedValueOnce(new ApiError("/api/submit", 0, ""))
      .mockRejectedValueOnce(new ApiError("/api/submit", 409, "open it again"));
    const { onExit } = await open(undefined, gallery);
    await press("e"); await press("Enter");
    expect(screen.getByRole("alert")).toHaveTextContent("Save failed: The server did not answer.");
    await press("Enter");
    expect(onExit).toHaveBeenCalledWith("Probably saved: 100. The answer got lost.", false);
  });

  it("has a way out, and no undo", async () => {
    vi.spyOn(api, "undo");
    const { onExit } = await open(undefined, gallery);
    expect(screen.queryByRole("button", { name: /^Undo/ })).toBeNull();
    await press("u"); await press("z", { ctrlKey: true });
    expect(api.undo).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(button(/← Gallery/)); });
    expect(api.release).toHaveBeenCalledWith(100);
    expect(onExit).toHaveBeenCalledWith();
  });

  it("opens the image again, as it is now, when it has changed", async () => {
    vi.mocked(api.submit).mockRejectedValueOnce(new ApiError("/api/submit", 409, "the label has changed"));
    const openImage = vi.spyOn(api, "openImage").mockRejectedValueOnce(new ApiError("/api/open", 409, "anna is working on this image now"));
    await open(undefined, gallery);
    await press("k");
    expect(screen.getByRole("alert")).toHaveTextContent("the label has changed");
    await act(async () => { fireEvent.click(button(/^Open it again/)); });
    expect(screen.getByText("Could not open it: anna is working on this image now")).toBeInTheDocument();
    openImage.mockResolvedValue(payload("100", { lease_id: 101, version: "newer" }));
    await act(async () => { fireEvent.click(button(/^Open it again/)); });
    expect(openImage).toHaveBeenLastCalledWith("ds", "100", 1);
    expect(screen.queryByRole("alert")).toBeNull();
    await press("k");
    expect(vi.mocked(api.submit).mock.lastCall![0].version).toBe("newer");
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
    render(<StrictMode><ReviewView user={{ user_id: 1, username: "b" }} dataset="ds" queue={ALL} first={payload("100")}
      model="" onModel={() => {}} onExhausted={() => {}} onExit={() => {}} onUnauthorized={() => {}} /></StrictMode>);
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
    expect(api.undo).toHaveBeenCalledWith({ dataset: "ds", task: "all", order: "name", user_id: 1, lease_id: 200 });
    expect(screen.getByText("100")).toBeInTheDocument();
    expect(screen.getByText("Undone: dropped 100")).toBeInTheDocument();
  });

  it("works with Ctrl+Z, also while the next picture still loads", async () => {
    await open();
    pictures.auto = false;
    await press("d"); await press("z", { ctrlKey: true });
    expect(api.undo).toHaveBeenCalledTimes(1);
  });

  it("asks what is open after an undo without an answer, and undoes nothing more", async () => {
    const lost = new ApiError("/x", 0, "");
    vi.mocked(api.undo).mockRejectedValue(lost);
    vi.spyOn(api, "lease").mockRejectedValueOnce(lost).mockResolvedValueOnce(payload("300"));
    await open();
    await press("d"); await press("u");
    expect(screen.getByRole("alert")).toHaveTextContent("Undo failed: The server did not answer.");
    await press("u");
    expect(screen.getByText("300")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("This is the image that is open now.");
    expect(screen.queryByText("Dropped 100")).toBeNull();
    expect(api.undo).toHaveBeenCalledTimes(1);
    vi.mocked(api.lease).mockResolvedValue(payload("300"));
    await press("u");                       // now it is known what that would take back
    expect(api.undo).toHaveBeenCalledTimes(2);
  });

  it("can undo as usual after the next action", async () => {
    vi.mocked(api.undo).mockRejectedValueOnce(new ApiError("/x", 0, ""));
    vi.spyOn(api, "lease").mockRejectedValue(new ApiError("/x", 0, ""));
    await open();
    await press("u"); await press("k"); await press("u");
    expect(api.undo).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Undone: dropped 100")).toBeInTheDocument();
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
  it("shows unreadable rows, a trainer warning, who made the label and that it is disputed", async () => {
    await open(payload("100", {
      label_error: "row 2: 17 columns", label_warning: "a point outside the image",
      flag: { score: 0.618, reason: "iou=0.40 kd=0.310" }, prelabeled: true,
    }));
    expect(screen.getByText(/row 2: 17 columns/)).toBeInTheDocument();
    expect(screen.getByText(/would skip this image: a point outside/)).toBeInTheDocument();
    expect(screen.getByText("Disputed 0.62")).toHaveAttribute("title", "iou=0.40 kd=0.310");
    expect(screen.getByText("Labelled by a model, not checked")).toBeInTheDocument();
  });

  it("lists the people and steps through them with Tab", async () => {
    await open();
    expect(screen.getByText("15/15")).toBeInTheDocument();
    await press("Tab");
    expect(button(/Player 1/)).toHaveAttribute("aria-pressed", "true");
  });

  it("v walks through the views", async () => {
    await open();
    const active = () => document.querySelector(".view-control .active")!.textContent;
    const seen = [active()];
    for (let i = 0; i < 3; i++) { await press("v"); seen.push(active()); }
    expect(seen).toEqual(["Suggestions", "Labels", "Picture", "Suggestions"]);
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

describe("ReviewView: out of a dispute", () => {
  const one = { queue: null, origin: "disputes" } as const;

  it("starts in the editor, and leads back with what was done", async () => {
    vi.mocked(api.submit).mockResolvedValue({ next: null });
    pictures.auto = false;
    const { onExit } = await open(payload("100"), one);
    expect(screen.queryByText("EDIT")).toBeNull();
    await act(async () => pictureOf("100").onload());
    expect(screen.getByText("EDIT")).toBeInTheDocument();
    await press("Tab"); await press("x"); await press("Enter");
    expect(api.submit).toHaveBeenCalledWith({ dataset: "ds", stem: "100", user_id: 1, action: "edit", instances: [], version: "v100" });
    expect(onExit).toHaveBeenCalledWith("Saved 100");
  });

  it("can be left with the keyboard, and opens the editor only once", async () => {
    const { onExit } = await open(payload("100"), one);
    await press("Escape");
    expect(screen.queryByText("EDIT")).toBeNull();
    expect(button(/^← Disputes/)).toBeInTheDocument();
    expect(onExit).not.toHaveBeenCalled();
    await press("Escape");
    expect(api.release).toHaveBeenCalledWith(100);
    expect(onExit).toHaveBeenCalledWith();
  });

  it("does not leave a queue with Escape", async () => {
    const { onExit } = await open();
    await press("Escape");
    expect(onExit).not.toHaveBeenCalled();
  });
});
