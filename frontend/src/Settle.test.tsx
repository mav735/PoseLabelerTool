import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "./api";
import { ApiError, type Leased } from "./api";
import { Settle, SETTLE_START, type SettlePlace } from "./Settle";
import type { CheckInfo, CheckRow, Kpt } from "./types";

const user = { user_id: 1, username: "anna" };
const kpts = Array.from({ length: 15 }, (_, k) => [0.2, 0.1 + 0.05 * k, 2] as Kpt);
const person = (cx: number) => ({ cx, cy: 0.5, w: 0.1, h: 0.2, kpts });
const check = (id: number, over: Partial<CheckInfo> = {}): CheckInfo => ({
  id, stem: `s${id}`, width: 640, height: 640, status: "disputed",
  first: { user: "anna", action: "keep", instances: [person(0.2), person(0.5)], comment: "" },
  second: { user: "ben", action: "edit", instances: [person(0.2), person(0.5)], comment: "" },
  result: { missing: [], extra: [], points: [{ first: 1, second: 1, k: 7, d: 0.2 }] }, ...over,
});
const row = ({ id, stem }: CheckInfo): CheckRow => ({ id, stem, first: "anna", second: "ben", answered_at: "" });
const leased = (stem: string, lease_id = 70): Leased => ({ stem, width: 640, height: 640, instances: [], lease_id });
const refuse = (detail: string, status = 409) => new ApiError("/x", status, detail);

/** What the server has. */
let checks: CheckInfo[];
const listed = () => checks.filter((c) => c.status === "disputed").map(row);
const becomes = (id: number, status: CheckInfo["status"]) => { checks = checks.map((c) => c.id === id ? { ...c, status } : c); };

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

const onReview = vi.fn(), onBack = vi.fn(), onUnauthorized = vi.fn();
let place: SettlePlace;
function Shell({ start }: { start: Partial<SettlePlace> }) {
  const [at, setAt] = useState<SettlePlace>({ ...SETTLE_START, ...start });
  place = at;
  return <Settle user={user} dataset="ds" place={at} onPlace={(next) => setAt((all) => ({ ...all, ...next }))}
    onReview={onReview} onBack={onBack} onUnauthorized={onUnauthorized} />;
}
let clock = 0;
async function show(start: Partial<SettlePlace> = {}) {
  const r = render(<Shell start={start} />);
  await act(async () => {});
  return r;
}
async function press(key: string, more = {}) {
  const code = /^[a-z]$/.test(key) ? "Key" + key.toUpperCase() : /^\d$/.test(key) ? "Digit" + key : key;
  await act(async () => { fireEvent.keyDown(document.body, { key, code, ...more }); });
}
const button = (name: RegExp) => screen.getByRole("button", { name });
const settled = () => vi.mocked(api.settleCheck).mock.calls;
const onScreen = () => document.querySelector(".dedup-head .stem-text")?.textContent;

beforeAll(() => {
  for (const side of ["clientWidth", "clientHeight"]) {
    Object.defineProperty(HTMLCanvasElement.prototype, side, { configurable: true, get: () => 640 });
  }
});
beforeEach(() => {
  vi.restoreAllMocks();
  for (const f of [onReview, onBack, onUnauthorized]) f.mockReset();
  pictures.auto = true;
  pictures.open = [];
  vi.stubGlobal("Image", FakeImage);
  // Enough time passes between any two looks at the clock.
  vi.spyOn(Date, "now").mockImplementation(() => clock += 1000);
  checks = [check(1), check(2), check(3)];
  vi.spyOn(api, "listDisputes").mockImplementation(async () => listed());
  vi.spyOn(api, "getCheck").mockImplementation(async (id) => checks.find((c) => c.id === id)!);
  vi.spyOn(api, "settleCheck").mockImplementation(async (id) => { becomes(id, "settled"); return { ok: true }; });
  vi.spyOn(api, "openImage").mockImplementation(async (_ds, stem) => leased(stem));
  vi.spyOn(api, "release").mockResolvedValue({ ok: true });
  vi.spyOn(api, "undo").mockImplementation(async () => {
    const last = checks.filter((c) => c.status === "settled").pop()!;
    becomes(last.id, "disputed");
    return { ...leased(last.stem), undone: "keep" };
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Settle: going through", () => {
  it("shows both answers and what differs, and settles with the keyboard until nothing is left", async () => {
    await show();
    expect(screen.getByText("Player 2: the left wrist is in another place.")).toBeInTheDocument();
    expect(screen.getByLabelText("The answer of anna")).toBeInTheDocument();
    expect(screen.getByText("(you)")).toBeInTheDocument();
    expect(screen.getByText("Edited · 2 people")).toBeInTheDocument();
    expect(screen.getByText("3 left")).toBeInTheDocument();
    await press("1");
    expect(onScreen()).toBe("s2");
    expect(screen.getByText("Took anna's answer: s1")).toBeInTheDocument();
    await press("2");
    await press("1");
    expect(settled()).toEqual([[1, 1, "first"], [2, 1, "second"], [3, 1, "first"]]);
    expect(screen.getByText("Nothing left to settle.")).toBeInTheDocument();
    expect(button(/back to quality/i)).toHaveFocus();
  });

  it("goes on with those that came in the meantime", async () => {
    checks = [check(1)];
    await show();
    checks.push(check(9));
    await press("1");
    expect(onScreen()).toBe("s9");
  });

  it("fetches the next one in advance", async () => {
    await show();
    expect(vi.mocked(api.getCheck).mock.calls).toEqual([[1], [2]]);
    pictures.auto = false;
    await press("1");
    expect(onScreen()).toBe("s2");
    expect(button(/take this/i)).toBeEnabled();        // no waiting in between
    expect(vi.mocked(api.getCheck).mock.calls).toEqual([[1], [2], [3]]);
  });

  it("takes neither a held key nor the second press of a double one for the next image", async () => {
    let answer: () => void = () => {};
    await show();
    vi.mocked(api.settleCheck).mockImplementationOnce((id) => new Promise((ok) => { answer = () => { becomes(id, "settled"); ok({ ok: true }); }; }));
    await press("1", { repeat: true });
    expect(settled()).toHaveLength(0);
    await press("1"); await press("1"); await press("2"); await press("ArrowRight");
    expect(settled()).toHaveLength(1);
    vi.mocked(Date.now).mockReturnValue(clock);
    await act(async () => answer());
    expect(onScreen()).toBe("s2");
    await press("1");
    expect(settled()).toHaveLength(1);
    vi.mocked(Date.now).mockReturnValue(clock + 400);
    await press("1");
    expect(settled()).toHaveLength(2);
  });

  it("skips, goes back, and offers the skipped ones at the end", async () => {
    await show();
    await press("ArrowRight"); await press("ArrowRight");
    expect(onScreen()).toBe("s3");
    expect(screen.getByText("3 left, 2 skipped")).toBeInTheDocument();
    await press("ArrowLeft");
    expect(onScreen()).toBe("s2");
    await press("ArrowRight"); await press("1");
    expect(screen.getByText("Only the 2 disputes you skipped are left.")).toBeInTheDocument();
    fireEvent.click(button(/go through them again/i));
    await act(async () => {});
    expect(onScreen()).toBe("s1");
    expect(settled()).toEqual([[3, 1, "first"]]);
  });

  it("says what taking the second answer does when it is not a label", async () => {
    checks = [check(1, { second: { user: "ben", action: "drop", instances: [], comment: "" } }),
      check(2, { second: { user: "ben", action: "unsure", instances: [], comment: "a scarecrow?" } })];
    await show();
    expect(screen.getByText("ben would drop this image.")).toBeInTheDocument();
    expect(button(/^drop the image/i)).toBeInTheDocument();
    await press("ArrowRight");
    expect(screen.getByText("ben was not sure: a scarecrow?")).toBeInTheDocument();
    expect(button(/^leave the question/i)).toBeInTheDocument();
  });

  it("steps through the people that differ with Tab", async () => {
    checks = [check(1, { result: { missing: [0], extra: [], points: [{ first: 1, second: 1, k: 7, d: 0.2 }] } })];
    await show();
    expect(screen.getByText("2 people differ.")).toBeInTheDocument();
    const active = () => screen.getAllByRole("button", { pressed: true }).map((b) => b.textContent);
    expect(screen.queryAllByRole("button", { pressed: true })).toEqual([]);
    await press("Tab");
    expect(active()).toEqual(["Player 1 only anna has this person"]);
    await press("Tab");
    expect(active()).toEqual(["Player 2 the left wrist is in another place"]);
    await press("Tab"); await press("Tab", { shiftKey: true });
    expect(active()).toEqual(["Player 2 the left wrist is in another place"]);
    fireEvent.click(button(/Player 2/));
    expect(screen.queryAllByRole("button", { pressed: true })).toEqual([]);
  });
});

describe("Settle: other people", () => {
  it("passes over one that somebody else settled, with the server's sentence", async () => {
    await show();
    becomes(1, "settled");
    vi.mocked(api.settleCheck).mockRejectedValueOnce(refuse("this dispute was settled already"));
    await press("2");
    expect(screen.getByText("s1 was passed over: this dispute was settled already")).toBeInTheDocument();
    expect(onScreen()).toBe("s2");
    expect(screen.getByText("2 left")).toBeInTheDocument();
    await press("1");
    expect(screen.queryByText(/passed over/)).toBeNull();
    expect(screen.getByText("1 left")).toBeInTheDocument();
  });

  it("keeps one whose image is open elsewhere for later", async () => {
    await show();
    vi.mocked(api.settleCheck).mockRejectedValueOnce(refuse("ben has this image open right now"));
    await press("1");
    expect(onScreen()).toBe("s2");
    expect(screen.getByText("3 left, 1 skipped")).toBeInTheDocument();
  });

  it("passes over one whose second answer was taken back", async () => {
    await show();
    checks = checks.slice(1);
    vi.mocked(api.settleCheck).mockRejectedValueOnce(refuse("unknown check", 404));
    await press("1");
    expect(screen.getByText("s1 was passed over: the second answer was taken back.")).toBeInTheDocument();
    expect(onScreen()).toBe("s2");
    cleanup();
    vi.mocked(api.getCheck).mockImplementation(async (id) => { if (id === 3) throw refuse("unknown check", 404); return check(id); });
    checks = [check(3), check(4)];
    await show();
    expect(screen.getByText("s3 was passed over: the second answer was taken back.")).toBeInTheDocument();
    expect(onScreen()).toBe("s4");
  });

  it("does not show one that is no longer disputed, and never turns in circles over it", async () => {
    vi.mocked(api.getCheck).mockImplementation(async (id) => check(id, { status: id === 1 ? "void" : "disputed" }));
    checks = [check(1)];
    await show();
    expect(screen.getByText(/s1 was passed over: somebody has settled it/)).toBeInTheDocument();
    expect(screen.getByText("Only the 1 dispute you skipped is left.")).toBeInTheDocument();
    expect(vi.mocked(api.listDisputes).mock.calls.length).toBeLessThan(4);
  });
});

describe("Settle: undo", () => {
  it("brings the dispute back, also after the last one, as often as something was settled", async () => {
    await show();
    await press("u");
    expect(api.undo).not.toHaveBeenCalled();          // nothing was done here yet
    await press("1"); await press("1"); await press("2");
    expect(screen.getByText("Nothing left to settle.")).toBeInTheDocument();
    await press("u");
    expect(api.undo).toHaveBeenCalledWith({ dataset: "ds", user_id: 1 });
    expect(onScreen()).toBe("s3");
    expect(screen.getByText("Undone: s3")).toBeInTheDocument();
    expect(api.release).toHaveBeenCalledWith(70);
    fireEvent.click(button(/^undo/i));
    await act(async () => {});
    expect(onScreen()).toBe("s2");
    await press("z", { ctrlKey: true }); await press("u");
    expect(onScreen()).toBe("s1");
    expect(api.undo).toHaveBeenCalledTimes(3);
    await press("2");
    expect(settled().pop()).toEqual([1, 1, "second"]);
  });

  it("opens the image again after an edit, which had ended the dispute", async () => {
    vi.mocked(api.undo).mockResolvedValue({ ...leased("s0"), undone: "edit" });
    await show({ undo: 1, last: "Saved s0" });
    await press("u");
    expect(onReview).toHaveBeenCalledWith(expect.objectContaining({ stem: "s0", lease_id: 70 }));
    expect(api.release).not.toHaveBeenCalled();
    expect(place).toMatchObject({ undo: 0, last: "Undone: s0" });
  });

  it("offers no second undo when it is not known what the first one did", async () => {
    await show();
    await press("1"); await press("1");
    vi.mocked(api.undo).mockRejectedValue(refuse("", 0));
    await press("u");
    expect(screen.getByRole("alert")).toHaveTextContent("Could not undo: The server did not answer.");
    await press("u");
    expect(api.undo).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: /^undo/i })).toBeNull();
  });

  it("gives the image back when the user has left meanwhile", async () => {
    let answer: () => void = () => {};
    vi.mocked(api.undo).mockReturnValue(new Promise((ok) => { answer = () => ok({ ...leased("s1"), undone: "keep" }); }));
    const { unmount } = await show({ undo: 1 });
    await press("u");
    unmount();
    await act(async () => answer());
    expect(api.release).toHaveBeenCalledWith(70);
    expect(onReview).not.toHaveBeenCalled();
  });
});

describe("Settle: editor", () => {
  it("opens the image, and is at the same place afterwards", async () => {
    const { unmount } = await show();
    await press("ArrowRight"); await press("e");
    expect(api.openImage).toHaveBeenCalledWith("ds", "s2", 1);
    expect(onReview).toHaveBeenCalledWith(leased("s2"));
    unmount();
    checks.unshift(check(0));                          // an older one came back meanwhile
    await show(place);
    expect(onScreen()).toBe("s2");
    expect(screen.getByText("4 left, 1 skipped")).toBeInTheDocument();
  });

  it("goes on with the next one when the edit has ended the dispute", async () => {
    becomes(2, "void");
    await show({ at: 2, skipped: [1], last: "Saved s2", undo: 1 });
    expect(onScreen()).toBe("s3");
    expect(screen.getByText("Saved s2")).toBeInTheDocument();
  });

  it("stays and says why the image cannot be opened", async () => {
    vi.mocked(api.openImage).mockRejectedValue(refuse("ben has this image open right now"));
    await show();
    await press("e");
    expect(screen.getByRole("alert")).toHaveTextContent("Could not open s1: ben has this image open right now");
    expect(onScreen()).toBe("s1");
  });
});

describe("Settle: failures", () => {
  it("decides nothing without the picture, but can go on", async () => {
    pictures.auto = false;
    await show();
    await press("1"); await press("e");
    await act(async () => pictures.open[0].onerror());
    expect(screen.getByText(/this picture could not be loaded/i)).toBeInTheDocument();
    await press("2");
    expect(settled()).toHaveLength(0);
    expect(api.openImage).not.toHaveBeenCalled();
    fireEvent.click(button(/^retry$/i));
    await act(async () => pictures.open[1].onload());
    expect(button(/keep this/i)).toBeEnabled();
    await press("ArrowRight");
    expect(onScreen()).toBe("s2");
  });

  it("stays when a decision was not saved", async () => {
    await show();
    vi.mocked(api.settleCheck).mockRejectedValueOnce(refuse("", 500));
    await press("1");
    expect(screen.getByRole("alert")).toHaveTextContent("Not saved: The server returned an error (500).");
    expect(onScreen()).toBe("s1");
    await press("1");
    expect(settled()).toHaveLength(2);
    expect(onScreen()).toBe("s2");
  });

  it("tells a failed list from an empty one, and a failed answer from a disputed one", async () => {
    vi.mocked(api.listDisputes).mockRejectedValueOnce(refuse("", 500));
    vi.mocked(api.getCheck).mockRejectedValueOnce(refuse("", 500));
    await show();
    expect(screen.getByText(/could not load the disputes/i)).toBeInTheDocument();
    fireEvent.click(button(/retry/i));
    await act(async () => {});
    expect(screen.getByText(/could not load the two answers/i)).toBeInTheDocument();
    fireEvent.click(button(/retry/i));
    await act(async () => {});
    expect(screen.getByText(/left wrist is in another place/i)).toBeInTheDocument();
  });

  it("goes to the login when the server does not know the user", async () => {
    await show();
    vi.mocked(api.settleCheck).mockRejectedValueOnce(refuse("unknown user", 401));
    await press("1");
    expect(onUnauthorized).toHaveBeenCalled();
  });
});
