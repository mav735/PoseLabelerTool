import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "./api";
import { ApiError } from "./api";
import { Quality } from "./Quality";
import type { QualityInfo } from "./types";

const person = (user_id: number, username: string, over = {}): QualityInfo["people"][number] => ({
  user_id, username, done: 0, keep: 0, edit: 0, clear: 0, drop: 0, unsure: 0, corrected: 0, checked: 0, agreed: 0, ...over,
});
const people = [
  person(1, "anna", { done: 1200, keep: 1000, corrected: 3, checked: 40, agreed: 30 }),
  person(2, "ben", { done: 50, keep: 50, corrected: 5, checked: 2, agreed: 2 }),
  person(3, "eva", { done: 90 }),
  person(4, "new", {}),
];
const info = (over: Partial<QualityInfo> = {}): QualityInfo => ({
  share: 0.03, checks: { open: 4, agreed: 45, disputed: 6, settled: 7 }, people,
  points: [{ k: 0, compared: 57, differ: 0 }, { k: 7, compared: 50, differ: 9 }, { k: 8, compared: 0, differ: 0 }, { k: 9, compared: 400, differ: 1 }],
  ...over,
});
const NONE = { open: 0, agreed: 0, disputed: 0, settled: 0 };
const onSettle = vi.fn(), onBack = vi.fn();
function show(...answers: QualityInfo[]) {
  const get = vi.spyOn(api, "getQuality");
  for (const a of answers) get.mockResolvedValueOnce(a);
  return render(<Quality dataset="ds" onSettle={onSettle} onBack={onBack} />);
}
const button = (name: string | RegExp) => screen.findByRole("button", { name });
const names = () => screen.getAllByRole("rowheader").map((th) => th.textContent);
const head = (name: string) => screen.getByRole("columnheader", { name: new RegExp(`^${name}`) });

beforeEach(() => {
  vi.restoreAllMocks();
  onSettle.mockReset();
  vi.spyOn(api, "setCheckShare").mockResolvedValue({ ok: true });
});

describe("Quality: second looks", () => {
  it("shows the numbers and leads to the disputes", async () => {
    show(info());
    expect(await screen.findByText("78% of 58 answered")).toBeInTheDocument();
    expect(await button("3%")).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText(/second looks are off|second person\./i)).toBeNull();
    await userEvent.click(await button("Settle 6 disputed"));
    expect(onSettle).toHaveBeenCalled();
  });

  it.each<[string, Partial<QualityInfo>, RegExp]>([
    ["off", { share: 0, checks: NONE }, /second looks are off\. choose a share/i],
    ["off, with some still waiting", { share: 0 }, /off\. the ones that wait are still given out/i],
    ["one person", { checks: { ...NONE, open: 3 }, people: people.slice(0, 1) }, /need a second person\. so far only anna works/i],
    ["nobody yet", { checks: NONE, people: [] }, /need a second person\. so far nobody works/i],
    ["nothing answered", { checks: { ...NONE, open: 3 } }, /nobody has answered one yet/i],
    ["nothing picked", { checks: NONE }, /none has come up yet/i],
  ])("says why there is nothing to see: %s", async (_name, over, text) => {
    show(info(over));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText(/% of 0/)).toBeNull();
  });

  it("sets the share, and takes no second one while the first is on its way", async () => {
    let answer: () => void = () => {};
    vi.mocked(api.setCheckShare).mockReturnValue(new Promise((ok) => { answer = () => ok({ ok: true }); }));
    show(info());
    await userEvent.click(await button("5%"));
    await userEvent.click(await button("10%"));
    expect(vi.mocked(api.setCheckShare).mock.calls).toEqual([["ds", 0.05]]);
    expect(screen.getByText("Saving…")).toBeInTheDocument();
    expect(await button("3%")).toHaveAttribute("aria-pressed", "true");      // still what the server has
    await act(async () => answer());
    expect(await button("5%")).toHaveAttribute("aria-pressed", "true");
    expect(screen.queryByText("Saving…")).toBeNull();
    await userEvent.click(await button("5%"));
    expect(api.setCheckShare).toHaveBeenCalledTimes(1);
  });

  it("shows what the server has when the share could not be saved", async () => {
    vi.mocked(api.setCheckShare).mockRejectedValue(new ApiError("/x", 0, "The server took too long to answer."));
    show(info(), info({ share: 0.1 }));
    await userEvent.click(await button("Off"));
    expect(await screen.findByText("Not saved: The server took too long to answer.")).toBeInTheDocument();
    await waitFor(async () => expect(await button("10%")).toHaveAttribute("aria-pressed", "true"));
  });

  it("does not hide a share that is not among the usual ones", async () => {
    show(info({ share: 0.025 }));
    expect(await button("2.5%")).toHaveAttribute("aria-pressed", "true");
  });

  it("can be loaded again after a failure", async () => {
    vi.spyOn(api, "getQuality").mockRejectedValueOnce(new ApiError("/x", 500, "")).mockResolvedValue(info());
    render(<Quality dataset="ds" onSettle={onSettle} onBack={onBack} />);
    expect(await screen.findByText("Could not load the numbers: The server returned an error (500).")).toBeInTheDocument();
    await userEvent.click(await button("Retry"));
    expect(await button("Settle 6 disputed")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("Quality: people and points", () => {
  it("puts the count next to every share, and claims nothing where there is nothing", async () => {
    show(info());
    const row = async (name: string) => within((await screen.findByRole("rowheader", { name })).closest("tr")!)
      .getAllByRole("cell").slice(-2).map((td) => td.textContent);
    expect(await row("anna")).toEqual(["3 (<1%)", "75% (30 of 40)"]);
    expect(await row("eva")).toEqual(["0 (0%)", "–"]);
    expect(await row("new")).toEqual(["–", "–"]);
  });

  it("sorts by any column, and leaves those without a number at the end", async () => {
    show(info());
    await screen.findByText("anna");
    expect(names()).toEqual(["anna", "eva", "ben", "new"]);
    expect(head("Done")).toHaveAttribute("aria-sort", "descending");
    const by = (name: string) => fireEvent.click(within(head(name)).getByRole("button"));
    by("Corrected");
    expect(names()).toEqual(["ben", "anna", "eva", "new"]);
    by("Corrected");
    expect(names()).toEqual(["eva", "anna", "ben", "new"]);
    by("Agreement");
    expect(names()).toEqual(["ben", "anna", "eva", "new"]);
    by("Agreement");
    expect(names()).toEqual(["anna", "ben", "eva", "new"]);
    by("Person");
    expect(names()).toEqual(["anna", "ben", "eva", "new"]);
    expect(head("Person")).toHaveAttribute("aria-sort", "ascending");
    expect(head("Done")).not.toHaveAttribute("aria-sort");
  });

  it("lists the points that were compared, the worst first", async () => {
    const { container } = show(info());
    await screen.findByText("Left wrist");
    expect([...container.querySelectorAll(".quality-points li:not(.quality-axis)")].map((li) => li.textContent))
      .toEqual(["Left wrist18% (9 of 50)", "Left foot<1% (1 of 400)", "Head0% (0 of 57)"]);
  });

  it("says so when no point was compared and nobody has decided", async () => {
    show(info({ people: [], points: [{ k: 0, compared: 0, differ: 0 }] }));
    expect(await screen.findByText("No point has been compared yet.")).toBeInTheDocument();
    expect(screen.getByText("Nobody has decided about an image yet.")).toBeInTheDocument();
  });
});
