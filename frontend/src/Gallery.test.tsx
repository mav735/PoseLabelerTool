import { useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "./api";
import { ApiError, type Leased } from "./api";
import { SIDE_COLORS } from "./constants";
import { Gallery, GALLERY_START, type Place } from "./Gallery";
import type { GalleryItem, Kpt } from "./types";

const user = { user_id: 1, username: "anna" };
const leased: Leased = { stem: "s1", width: 10, height: 10, instances: [], lease_id: 9 };
const hour = () => new Date(Date.now() - 3 * 3600_000).toISOString();
const item = (stem: string, over: Partial<GalleryItem> = {}): GalleryItem => ({
  stem, status: "todo", in_trash: true, prelabeled: false, instances: [], score: null, question: null,
  last: null, open_by: null, ...over,
});
const many = (n: number, from = 0) => Array.from({ length: n }, (_, i) => item(`s${from + i}`));

const onReview = vi.fn(), onBack = vi.fn(), onUnauthorized = vi.fn();
let place: Place;
function Shell({ start, done }: { start: Partial<Place>; done?: string }) {
  const [at, setAt] = useState<Place>({ ...GALLERY_START, ...start });
  place = at;
  return <Gallery user={user} dataset="ds" done={done} place={at} onPlace={(next) => setAt((all) => ({ ...all, ...next }))}
    onReview={onReview} onBack={onBack} onUnauthorized={onUnauthorized} />;
}
const show = (start: Partial<Place> = {}, done?: string) => render(<Shell start={start} done={done} />);
const images = (items: GalleryItem[], total = items.length) =>
  vi.spyOn(api, "listImages").mockResolvedValue({ total, items });
const tile = (stem: string) => screen.findByRole("button", { name: new RegExp(`^(Restore )?${stem}(\\.|$)`) });
const lastQuery = () => vi.mocked(api.listImages).mock.lastCall![1];

beforeEach(() => {
  vi.restoreAllMocks();
  for (const f of [onReview, onBack, onUnauthorized]) f.mockReset();
  images(many(3));
  vi.spyOn(api, "listReviewers").mockResolvedValue([{ user_id: 2, username: "ben" }]);
  vi.spyOn(api, "openImage").mockResolvedValue(leased);
  vi.spyOn(api, "release").mockResolvedValue({ ok: true });
});
afterEach(() => vi.useRealTimers());

describe("Gallery: tiles", () => {
  it.each<[string, Partial<GalleryItem>, string[]]>([
    ["to do", { score: 0.62, prelabeled: true }, ["Not reviewed", "nobody · by a model · disputed 0.62"]],
    ["reviewed", { status: "reviewed", last: { user: "ben", action: "keep", at: hour() } }, ["Reviewed", "Kept by ben · 3 h ago"]],
    ["reviewed long ago", { status: "reviewed" }, ["Reviewed"]],
    ["question", { status: "unsure", question: { user: "ben", text: "a scarecrow?", at: hour() } }, ["Question", "ben is not sure: a scarecrow?"]],
    ["question without words", { status: "unsure", question: { user: "ben", text: "", at: hour() } }, ["ben is not sure"]],
    ["dropped", { status: "dropped", last: { user: "ben", action: "drop", at: hour() } }, ["Dropped by ben · 3 h ago"]],
    ["deleted as a duplicate", { status: "dropped", last: { user: "ben", action: "keep", at: hour() } }, ["Dropped"]],
    ["purged", { status: "dropped", in_trash: false }, ["Dropped", "The file is gone"]],
    ["restored", { last: { user: "ben", action: "drop", at: hour() } }, ["Not reviewed"]],
    ["open elsewhere", { open_by: "ben" }, ["Open: ben · nobody"]],
  ])("tell in words: %s", async (_name, over, texts) => {
    images([item("100", over)]);
    show();
    const li = (await tile("100")).closest("li")!;
    for (const text of texts) expect(within(li).getAllByText(text)[0]).toBeInTheDocument();
  });

  it("show the skeletons in the side colours, but never without the picture", async () => {
    const kpts: Kpt[] = Array.from({ length: 15 }, () => [0, 0, 0]);
    kpts[1] = [0.5, 0.2, 2]; kpts[3] = [0.6, 0.3, 1];        // chest and left shoulder
    images([item("100", { instances: [{ cx: 0.5, cy: 0.5, w: 1, h: 1, kpts }] })]);
    const { container } = show();
    await tile("100");
    const line = () => container.querySelector(`path[stroke="${SIDE_COLORS.left}"]`);
    expect(line()).toBeNull();
    const img = container.querySelector("img")!;
    Object.defineProperties(img, { naturalWidth: { value: 200 }, naturalHeight: { value: 100 } });
    fireEvent.load(img);
    expect(container.querySelector(".tile-labels")).toHaveAttribute("viewBox", "0 0 200 100");
    expect(line()).toHaveAttribute("d", "M100.0 20.0L120.0 30.0");
    expect(container.querySelector(`path[stroke="${SIDE_COLORS.right}"]`)).toHaveAttribute("d", "");
    fireEvent.error(container.querySelector("img")!);
    expect(screen.getByText("no preview")).toBeInTheDocument();
    expect(line()).toBeNull();
  });
});

describe("Gallery: finding", () => {
  it("asks for what the filters say, from the first page", async () => {
    images(many(60), 200);
    show();
    await userEvent.click(await screen.findByRole("button", { name: "Next" }));
    await waitFor(() => expect(lastQuery()).toEqual(
      { status: "", user_id: undefined, action: "", q: "", sort: "name", offset: 60, limit: 60 }));
    await userEvent.click(screen.getByRole("button", { name: "Reviewed" }));
    await userEvent.selectOptions(screen.getByLabelText("Reviewed by"), await screen.findByRole("option", { name: "ben" }));
    await userEvent.selectOptions(screen.getByLabelText("Decision"), "Edited");
    await userEvent.selectOptions(screen.getByLabelText("Order"), "Latest first");
    await userEvent.type(screen.getByLabelText(/file name/i), " 17.JPG ");
    await waitFor(() => expect(lastQuery()).toEqual(
      { status: "reviewed", user_id: 2, action: "edit", q: "17", sort: "recent", offset: 0, limit: 60 }));
  });

  it("asks once for a word, not for every letter", async () => {
    show();
    await tile("s0");
    await userEvent.type(screen.getByLabelText(/file name/i), "abc");
    await waitFor(() => expect(lastQuery()).toMatchObject({ q: "abc" }));
    expect(api.listImages).toHaveBeenCalledTimes(2);
  });

  it("drops an answer that comes after a newer one", async () => {
    const answers: Record<string, (items: GalleryItem[]) => void> = {};
    vi.spyOn(api, "listImages").mockImplementation((_ds, q) => new Promise((ok) => {
      answers[`${q!.q}${q!.status}`] = (items) => ok({ total: items.length, items });
    }));
    show();
    await waitFor(() => expect(answers[""]).toBeDefined());
    await userEvent.type(screen.getByLabelText(/file name/i), "a");
    await waitFor(() => expect(answers.a).toBeDefined());
    await userEvent.click(screen.getByRole("button", { name: "To do" }));
    await waitFor(() => expect(answers.atodo).toBeDefined());
    await act(async () => answers.atodo([item("newest")]));
    await act(async () => { answers.a([item("older")]); answers[""]([item("oldest")]); });
    expect(await tile("newest")).toBeInTheDocument();
    expect(screen.queryByText(/old/)).toBeNull();
    expect(screen.getByText("1 image")).toBeInTheDocument();
  });

  it("steps back to the last page when the list has become shorter", async () => {
    vi.spyOn(api, "listImages").mockImplementation(async (_ds, q) =>
      ({ total: 70, items: q!.offset! < 70 ? many(10, 60) : [] }));
    show({ page: 4 });
    expect(await screen.findByText("61–70 of 70 images")).toBeInTheDocument();
    expect(place.page).toBe(1);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  });

  it("tells nothing found from nothing there, and clears the filters", async () => {
    images([]);
    show();
    expect(await screen.findByText("There are no images here.")).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Order"), "Disputed first");
    await userEvent.click(screen.getByRole("button", { name: "Questions" }));
    expect(await screen.findByText("No image fits these filters.")).toBeInTheDocument();
    images(many(1));
    await userEvent.click(screen.getByRole("button", { name: /clear the filters/i }));
    await tile("s0");
    expect(lastQuery()).toMatchObject({ status: "", sort: "disputed" });
  });

  it("says that it is loading, and why loading failed", async () => {
    vi.spyOn(api, "listImages").mockRejectedValueOnce(new ApiError("/x", 500, "")).mockResolvedValue({ total: 1, items: many(1) });
    show();
    expect(screen.getByText("Loading images…")).toBeInTheDocument();
    expect(await screen.findByText("Could not load the images: The server returned an error (500).")).toBeInTheDocument();
    expect(screen.queryByText(/there are no images/i)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await tile("s0")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("never shows the answer to another question as if it were the one to this", async () => {
    show();
    await tile("s0");
    vi.mocked(api.listImages).mockRejectedValue(new ApiError("/x", 500, ""));
    await userEvent.click(screen.getByRole("button", { name: "Dropped" }));
    await screen.findByText(/could not load the images/i);
    expect(screen.queryByRole("button", { name: /^s0/ })).toBeNull();
  });

  it("keeps the page when only its refresh failed", async () => {
    show();
    await tile("s0");
    const { filters, page, shown } = place;
    vi.mocked(api.listImages).mockRejectedValue(new ApiError("/x", 0, ""));
    show({ filters, page, shown });
    expect(await screen.findByText(/could not load the images: the server did not answer/i)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^s0/ })).toHaveLength(2);
  });
});

describe("Gallery: opening", () => {
  it("leases the image once, however often it is clicked", async () => {
    let answer: (r: Leased) => void = () => {};
    vi.mocked(api.openImage).mockReturnValue(new Promise((ok) => { answer = ok; }));
    show();
    const button = await tile("s1");
    act(() => { button.click(); button.click(); });
    expect(api.openImage).toHaveBeenCalledTimes(1);
    expect(api.openImage).toHaveBeenCalledWith("ds", "s1", 1);
    expect(screen.getByText("Opening…")).toBeInTheDocument();
    await act(async () => answer(leased));
    expect(onReview).toHaveBeenCalledWith(leased);
  });

  it("ignores the end of a double click and a key that is still held", async () => {
    show();
    const button = await tile("s1");
    fireEvent.click(button, { detail: 2 });
    expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(false);
    expect(api.openImage).not.toHaveBeenCalled();
  });

  it.each(["ben has this image open", "this image was dropped"])("stays, says why and looks again: %s", async (reason) => {
    vi.mocked(api.openImage).mockRejectedValue(new ApiError("/api/open", 409, reason));
    show();
    const button = await tile("s1");
    images([item("s0"), item("s1", { open_by: "ben" })]);
    await userEvent.click(button);
    expect(await screen.findByText(`Could not open s1: ${reason}`)).toBeInTheDocument();
    expect(await screen.findByText(/^Open: ben/)).toBeInTheDocument();
    expect(onReview).not.toHaveBeenCalled();
    expect(await tile("s1")).toHaveFocus();
  });

  it("gives back an image that arrives after the user has left", async () => {
    let answer: (r: Leased) => void = () => {};
    vi.mocked(api.openImage).mockReturnValue(new Promise((ok) => { answer = ok; }));
    const { unmount } = show();
    await userEvent.click(await tile("s1"));
    unmount();
    await act(async () => answer(leased));
    expect(api.release).toHaveBeenCalledWith(9);
    expect(onReview).not.toHaveBeenCalled();
  });

  it("goes to the login when the server does not know the user", async () => {
    vi.mocked(api.openImage).mockRejectedValue(new ApiError("/api/open", 401, "unknown user"));
    show();
    await userEvent.click(await tile("s1"));
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled());
  });
});

describe("Gallery: keyboard", () => {
  /** Three columns, which jsdom does not lay out. */
  function layout() {
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      return Math.floor([...this.parentElement!.children].indexOf(this) / 3) * 100;
    });
  }

  it("moves between the tiles with the arrows and opens with Enter", async () => {
    layout();
    images(many(8));
    show();
    (await tile("s0")).focus();
    const press = async (keys: string, stem: string) => { await userEvent.keyboard(keys); expect(await tile(stem)).toHaveFocus(); };
    await press("{ArrowRight}{ArrowDown}", "s4");
    await press("{ArrowDown}", "s7");
    await press("{ArrowDown}", "s7");
    await press("{ArrowUp}{ArrowUp}{ArrowUp}", "s1");
    await press("{End}{ArrowRight}", "s7");
    await press("{Home}{ArrowLeft}", "s0");
    await press("{ArrowDown}{ArrowDown}", "s6");
    await press("{ArrowUp}{ArrowRight}{ArrowRight}{ArrowDown}", "s7");   // nothing right below: the last one
    await userEvent.keyboard("{Enter}");
    expect(api.openImage).toHaveBeenCalledWith("ds", "s7", 1);
  });

  it("leaves the shortcuts of the browser alone, and one stop for Tab", async () => {
    show();
    (await tile("s1")).focus();
    expect(fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft", altKey: true })).toBe(true);
    expect(await tile("s1")).toHaveFocus();
    expect(screen.getAllByRole("button").filter((b) => b.closest("li") && b.tabIndex === 0)).toEqual([await tile("s1")]);
  });

  it("comes back to the tile it left, or to the one now in its place", async () => {
    const shown = { key: JSON.stringify([GALLERY_START.filters, 0]), total: 3, items: many(3) };
    images([item("s0"), item("s2")]);
    const { container } = show({ shown, cursor: { stem: "s1", at: 1 }, scroll: 120 });
    expect(screen.getByRole("button", { name: /^s1/ })).toHaveFocus();
    expect(container.querySelector(".gallery-scroll")!.scrollTop).toBe(120);
    await waitFor(() => expect(screen.queryByRole("button", { name: /^s1/ })).toBeNull());
    expect(await tile("s2")).toHaveFocus();
  });

  it("passes over an image whose file is gone, which cannot be opened or restored", async () => {
    const restore = vi.spyOn(api, "trashRestore");
    images([item("s0", { status: "dropped" }), item("s1", { status: "dropped", in_trash: false }), item("s2", { status: "dropped" })]);
    show();
    (await tile("s0")).focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(await tile("s1")).toHaveFocus();
    await userEvent.keyboard("{Enter}{ArrowRight}");
    expect(await tile("s2")).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Restore s1" })).toBeNull();
    expect(restore).not.toHaveBeenCalled();
    expect(api.openImage).not.toHaveBeenCalled();
  });

  it("does not pull the focus out of the search field", async () => {
    show();
    await tile("s0");
    await userEvent.type(screen.getByLabelText(/file name/i), "s");
    await waitFor(() => expect(api.listImages).toHaveBeenCalledTimes(2));
    await screen.findByText("3 images");
    expect(screen.getByLabelText(/file name/i)).toHaveFocus();
  });
});

describe("Gallery: undo and restore", () => {
  it("undoes what was just done and opens that image", async () => {
    vi.spyOn(api, "undo").mockResolvedValue({ ...leased, stem: "s2", undone: "edit" });
    show({}, "Saved s2");
    expect(await screen.findByText("Saved s2")).toBeInTheDocument();
    await userEvent.keyboard("u");
    expect(api.undo).toHaveBeenCalledWith({ dataset: "ds", user_id: 1 });
    await waitFor(() => expect(onReview).toHaveBeenCalledWith(expect.objectContaining({ stem: "s2" })));
  });

  it("offers no undo without something to undo", async () => {
    const undo = vi.spyOn(api, "undo");
    show();
    await tile("s0");
    await userEvent.keyboard("u");
    await userEvent.keyboard("{Control>}z{/Control}");
    expect(undo).not.toHaveBeenCalled();
  });

  it.each([[404, "nothing to undo", "There is nothing to undo."],
    [409, "ben changed this image since", "Could not undo: ben changed this image since"],
    [0, "", "Could not undo: The server did not answer."]])(
    "explains an undo that ended with %s, and does not offer another", async (status, detail, text) => {
      vi.spyOn(api, "undo").mockRejectedValue(new ApiError("/api/undo", status, detail));
      show({}, "Saved s2");
      await userEvent.click(screen.getByRole("button", { name: /undo/i }));
      expect(await screen.findByText(text)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /undo/i })).toBeNull();
      expect(onReview).not.toHaveBeenCalled();
    });

  it("restores a dropped image instead of opening it", async () => {
    const restore = vi.spyOn(api, "trashRestore").mockResolvedValue({ ok: true });
    images([item("s0", { status: "dropped" }), item("s1", { status: "dropped" })]);
    show({}, "Dropped s0");
    const button = await screen.findByRole("button", { name: "Restore s0" });
    images([item("s1", { status: "dropped" })]);
    await userEvent.click(button);
    expect(restore).toHaveBeenCalledWith("ds", "s0");
    expect(await screen.findByText("Restored s0")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /undo/i })).toBeNull();
    expect(await tile("s1")).toHaveFocus();
    expect(api.openImage).not.toHaveBeenCalled();
  });

  it.each([[() => Promise.resolve({ ok: false }), /could not restore s0: it is not in the trash any more/i],
    [() => Promise.reject(new ApiError("/x", 409, "a label with that name exists")), /could not restore s0: a label with that name exists/i]])(
    "says why an image was not restored", async (answer, text) => {
      vi.spyOn(api, "trashRestore").mockImplementation(answer);
      images([item("s0", { status: "dropped" })]);
      show();
      await userEvent.click(await tile("s0"));
      expect(await screen.findByText(text)).toBeInTheDocument();
      expect(api.listImages).toHaveBeenCalledTimes(2);
    });
});
