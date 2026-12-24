import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "./App";
import * as api from "./api";
import type { Leased } from "./api";
import type { GalleryItem, Queue } from "./types";

// The review screen has its own tests; here only its contract with the shell matters.
vi.mock("./ReviewView", () => ({
  ReviewView: (p: { first: Leased; queue: Queue | null; origin?: string; model: string | null; onModel: (m: string) => void;
                    onExhausted: (held?: number, own?: boolean) => void; onExit: (done?: string, sure?: boolean) => void;
                    onUnauthorized: () => void }) => (
    <div>
      <p>reviewing {p.first.stem} of {p.queue ? `${p.queue.task}/${p.queue.order}` : `the ${p.origin}`} with [{String(p.model)}]</p>
      <button onClick={() => p.onModel("z.pt")}>other model</button>
      <button onClick={() => p.onExit("Saved 100")}>save</button>
      <button onClick={() => p.onExit("Probably saved", false)}>save, no answer</button>
      <button onClick={() => p.onExhausted()}>exhaust</button>
      <button onClick={() => p.onExhausted(3)}>exhaust held</button>
      <button onClick={() => p.onExhausted(0, true)}>exhaust own</button>
      <button onClick={() => p.onExit()}>exit</button>
      <button onClick={p.onUnauthorized}>unauthorized</button>
    </div>
  ),
}));

const dataset = { name: "people-v3", repo: null, revision: "main", local: true, ready: true, size_bytes: 1 };
const leased: Leased = { stem: "100", width: 4, height: 4, instances: [], lease_id: 3 };
const anna = { user_id: 1, username: "anna" };

function remember(session: object) { localStorage.setItem("plt.session", JSON.stringify(session)); }
const full = { user: anna, dataset: "people-v3", model: "y.pt", queue: { task: "all", order: "name" } };
const saved = () => JSON.parse(localStorage.getItem("plt.session")!);
const startButton = () => screen.findByRole("button", { name: /start reviewing/i });
async function start() {
  await waitFor(async () => expect(await startButton()).toBeEnabled());
  await userEvent.click(await startButton());
}

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  vi.spyOn(api, "login").mockResolvedValue(anna);
  vi.spyOn(api, "lease").mockResolvedValue(leased);
  vi.spyOn(api, "listDatasets").mockResolvedValue([dataset]);
  vi.spyOn(api, "listModels").mockResolvedValue([{ name: "y.pt", path: "y.pt" }]);
  vi.spyOn(api, "listJobs").mockResolvedValue([]);
  vi.spyOn(api, "stats").mockResolvedValue({ total: 10, done: 0, leased: 0, todo: 10, unsure: 1, disputed: 0 });
});

describe("App: session", () => {
  it("goes from login to the first image", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByLabelText(/username/i), "anna");
    await user.click(screen.getByRole("button", { name: /log in/i }));
    await user.click(await screen.findByRole("button", { name: "people-v3" }));
    await screen.findByRole("button", { name: /all images 10 left/i });
    await start();
    expect(await screen.findByText("reviewing 100 of all/name with [null]")).toBeInTheDocument();
    expect(api.lease).toHaveBeenCalledWith("people-v3", { task: "all", order: "name" }, 1);
  });

  it("keeps the user and the choices over a reload", async () => {
    remember(full);
    render(<App />);
    expect(await screen.findByText("Hi anna")).toBeInTheDocument();
    expect(await screen.findByText("people-v3 · 1 B")).toBeInTheDocument();
    await start();
    expect(await screen.findByText("reviewing 100 of all/name with [y.pt]")).toBeInTheDocument();
  });

  it.each<[string, object, Queue]>([
    ["task bad", { task: "bad" }, { task: "all", order: "disputed" }],
    ["task model", { task: "model" }, { task: "model", order: "name" }],
    ["no task", { task: null }, { task: "all", order: "name" }],
    ["nothing", {}, { task: "all", order: "name" }],
    ["a queue", { queue: { task: "unsure", order: "disputed" } }, { task: "unsure", order: "disputed" }],
    ["a broken queue", { queue: { task: "x", order: 1 } }, { task: "all", order: "name" }],
    ["no queue", { queue: null }, { task: "all", order: "name" }],
  ])("loads a session saved with %s", async (_name, old, queue) => {
    remember({ user: anna, dataset: "people-v3", model: "y.pt", ...old });
    render(<App />);
    await start();
    expect(api.lease).toHaveBeenCalledWith("people-v3", queue, 1);
    expect(saved()).toEqual({ user: anna, dataset: "people-v3", model: "y.pt", queue });
  });

  it("remembers the model that was chosen in the review", async () => {
    remember(full);
    render(<App />);
    await start();
    await userEvent.click(await screen.findByText("other model"));
    expect(screen.getByText(/with \[z\.pt\]/)).toBeInTheDocument();
    expect(saved()).toMatchObject({ model: "z.pt" });
  });

  it.each(["not json", "null", '{"user":"anna"}', '{"user":{"username":"x"}}'])(
    "shows the login for a broken session: %s", (raw) => {
      localStorage.setItem("plt.session", raw);
      render(<App />);
      expect(screen.getByLabelText(/username/i)).toBeInTheDocument();
    });

  it("lets another person take over", async () => {
    remember(full);
    render(<App />);
    await userEvent.click(await screen.findByRole("button", { name: /switch user/i }));
    expect(screen.getByLabelText(/username/i)).toHaveValue("");
    expect(saved()).toMatchObject({ user: null, dataset: "people-v3" });
  });

  it("asks to log in again, and says why, when the server does not know the user", async () => {
    remember(full);
    vi.mocked(api.lease).mockRejectedValue(new api.ApiError("/api/lease", 401, "unknown user"));
    render(<App />);
    await start();
    expect(await screen.findByText(/does not know this user/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/username/i)).toHaveValue("anna");
  });

  it("does the same when the review screen reports it", async () => {
    remember(full);
    render(<App />);
    await start();
    await userEvent.click(await screen.findByText("unauthorized"));
    expect(screen.getByText(/does not know this user/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /log in/i }));
    expect(await screen.findByText("Hi anna")).toBeInTheDocument();
  });

  it("shows why a login failed", async () => {
    vi.mocked(api.login).mockRejectedValue(new api.ApiError("/api/login", 0, ""));
    render(<App />);
    await userEvent.type(screen.getByLabelText(/username/i), "anna{Enter}");
    expect(await screen.findByText("Could not log in: The server did not answer.")).toBeInTheDocument();
  });
});

describe("App: start", () => {
  beforeEach(() => remember(full));

  it("takes one image however often Start is pressed", async () => {
    let answer: (r: Leased) => void = () => {};
    vi.mocked(api.lease).mockImplementation(() => new Promise((r) => { answer = r; }));
    render(<App />);
    await waitFor(async () => expect(await startButton()).toBeEnabled());
    const button = await startButton();
    // Two clicks in one batch: the second one comes before the button is redrawn.
    act(() => { button.click(); button.click(); });
    expect(await screen.findByRole("button", { name: "Starting…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /switch user/i })).toBeDisabled();
    expect(api.lease).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/gets scanned/i, undefined, { timeout: 3000 })).toBeInTheDocument();
    await act(async () => answer(leased));
    expect(screen.getByText(/reviewing 100/)).toBeInTheDocument();
  });

  it("shows the server's own reason when it cannot start, and can start again", async () => {
    vi.mocked(api.lease).mockRejectedValueOnce(new api.ApiError("/api/lease", 404, "dataset not ready"));
    render(<App />);
    await start();
    expect(await screen.findByText("Could not start: dataset not ready")).toBeInTheDocument();
    await start();
    expect(await screen.findByText(/reviewing 100/)).toBeInTheDocument();
  });
});

describe("App: finished", () => {
  beforeEach(() => remember(full));

  it("is not an error, and leads back to the setup", async () => {
    vi.mocked(api.lease).mockResolvedValue({ stem: null });
    render(<App />);
    await start();
    expect(await screen.findByText(/no images left in “All images”/i)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /back to setup/i }));
    expect(await screen.findByText("Hi anna")).toBeInTheDocument();
  });

  it("says when other people hold what is left, and can look again", async () => {
    render(<App />);
    await start();
    await userEvent.click(await screen.findByText("exhaust held"));
    expect(screen.getByRole("status")).toHaveTextContent(/someone else's screen \(3 now\)/i);
    await userEvent.click(screen.getByRole("button", { name: /check again/i }));
    expect(await screen.findByText(/reviewing 100/)).toBeInTheDocument();
  });

  it("says that only the user's own question is left", async () => {
    render(<App />);
    await start();
    await userEvent.click(await screen.findByText("exhaust own"));
    expect(screen.getByRole("status")).toHaveTextContent("No other question is waiting.");
  });

  it("undoes the last action and opens that image", async () => {
    vi.spyOn(api, "undo").mockResolvedValue({ ...leased, stem: "099", undone: "drop" });
    render(<App />);
    await start();
    await userEvent.click(await screen.findByText("exhaust"));
    await userEvent.click(screen.getByRole("button", { name: /undo last/i }));
    expect(await screen.findByText(/reviewing 099/)).toBeInTheDocument();
    expect(api.undo).toHaveBeenCalledWith({ dataset: "people-v3", task: "all", order: "name", user_id: 1 });
  });

  it.each([[404, "nothing to undo", "There is nothing to undo."],
    [409, "ben changed this image since", "Could not undo: ben changed this image since"]])(
    "explains an undo refused with %s", async (status, detail, text) => {
      vi.spyOn(api, "undo").mockRejectedValue(new api.ApiError("/api/undo", status, detail));
      render(<App />);
      await start();
      await userEvent.click(await screen.findByText("exhaust"));
      await userEvent.keyboard("u");
      expect(await screen.findByText(text)).toBeInTheDocument();
    });

  it("asks what is open after an undo without an answer, and undoes nothing more", async () => {
    const lost = new api.ApiError("/api/undo", 0, "");
    vi.spyOn(api, "undo").mockRejectedValue(lost);
    render(<App />);
    await start();
    await userEvent.click(await screen.findByText("exhaust"));
    vi.mocked(api.lease).mockRejectedValueOnce(lost).mockResolvedValueOnce({ ...leased, stem: "099" });
    await userEvent.keyboard("u");
    expect(await screen.findByText("Could not undo: The server did not answer.")).toBeInTheDocument();
    await userEvent.keyboard("u");
    expect(await screen.findByText(/reviewing 099/)).toBeInTheDocument();
    expect(api.undo).toHaveBeenCalledTimes(1);
  });

  it("can undo again when the first one did not get through", async () => {
    vi.spyOn(api, "undo").mockRejectedValueOnce(new api.ApiError("/api/undo", 0, ""))
      .mockResolvedValue({ ...leased, stem: "099", undone: "keep" });
    render(<App />);
    await start();
    await userEvent.click(await screen.findByText("exhaust"));
    vi.mocked(api.lease).mockResolvedValue({ stem: null, held: 0 });
    await userEvent.keyboard("u");
    expect(await screen.findByText("Could not undo: The server did not answer.")).toBeInTheDocument();
    await userEvent.keyboard("u");
    expect(await screen.findByText(/reviewing 099/)).toBeInTheDocument();
  });

  it("comes back to the setup when the user leaves the review", async () => {
    render(<App />);
    await start();
    await userEvent.click(await screen.findByText("exit"));
    expect(await screen.findByText("Hi anna")).toBeInTheDocument();
  });
});

describe("App: gallery", () => {
  const item = (stem: string): GalleryItem => ({
    stem, status: "reviewed", in_trash: false, prelabeled: false, instances: [], score: null, question: null,
    last: null, open_by: null,
  });
  const tile = (stem: string) => screen.findByRole("button", { name: new RegExp(`^${stem}`) });

  beforeEach(() => {
    remember(full);
    vi.spyOn(api, "listImages").mockResolvedValue({ total: 2, items: [item("100"), item("200")] });
    vi.spyOn(api, "listReviewers").mockResolvedValue([]);
    vi.spyOn(api, "openImage").mockResolvedValue(leased);
  });

  async function gallery() {
    render(<App />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Gallery" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Gallery" }));
  }

  it("opens one image and comes back to the same filters and tile", async () => {
    await gallery();
    await userEvent.click(await screen.findByRole("button", { name: "Reviewed" }));
    await waitFor(() => expect(api.listImages).toHaveBeenLastCalledWith("people-v3", expect.objectContaining({ status: "reviewed" })));
    await userEvent.click(await tile("200"));
    expect(await screen.findByText("reviewing 100 of the gallery with [y.pt]")).toBeInTheDocument();
    await userEvent.click(screen.getByText("save"));
    expect(screen.getByRole("button", { name: "Reviewed" })).toHaveAttribute("aria-pressed", "true");
    expect(await tile("200")).toHaveFocus();
    expect(screen.getByText("Saved 100")).toBeInTheDocument();
    await waitFor(() => expect(api.listImages).toHaveBeenCalledTimes(3));
  });

  it("offers no undo for what may not have worked", async () => {
    await gallery();
    await userEvent.click(await tile("100"));
    await userEvent.click(await screen.findByText("save, no answer"));
    expect(screen.getByText("Probably saved")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /undo/i })).toBeNull();
  });

  it("claims nothing when the image was left as it was", async () => {
    await gallery();
    await userEvent.click(await tile("100"));
    await userEvent.click(await screen.findByText("exit"));
    expect(await tile("100")).toHaveFocus();
    expect(screen.queryByRole("button", { name: /undo/i })).toBeNull();
  });

  it("starts anew with another dataset", async () => {
    vi.mocked(api.listDatasets).mockResolvedValue([dataset, { ...dataset, name: "hands-v1" }]);
    await gallery();
    await userEvent.click(await screen.findByRole("button", { name: "Reviewed" }));
    await userEvent.click(screen.getByRole("button", { name: /setup/i }));
    await userEvent.click(await screen.findByTestId("step-dataset"));
    await userEvent.click(await screen.findByRole("button", { name: "hands-v1" }));
    await userEvent.click(screen.getByRole("button", { name: "Gallery" }));
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(api.listImages).toHaveBeenLastCalledWith("hands-v1", expect.objectContaining({ status: "" })));
  });
});

describe("App: quality", () => {
  const rows = [1, 2, 3].map((id) => ({ id, stem: `s${id}`, first: "anna", second: "ben", answered_at: "" }));
  const answer = { user: "ben", action: "keep" as const, instances: [], comment: "" };

  beforeEach(() => {
    remember(full);
    vi.spyOn(api, "getQuality").mockResolvedValue({
      share: 0.03, checks: { open: 0, agreed: 0, disputed: 3, settled: 0 }, people: [], points: [] });
    vi.spyOn(api, "listDisputes").mockResolvedValue(rows);
    vi.spyOn(api, "getCheck").mockImplementation(async (id) => ({
      id, stem: `s${id}`, width: 4, height: 4, status: "disputed", first: { ...answer, user: "anna" }, second: answer,
      result: { missing: [], extra: [], points: [] } }));
    vi.spyOn(api, "openImage").mockResolvedValue(leased);
    vi.stubGlobal("Image", class { onload = () => {}; set src(_url: string) { queueMicrotask(() => this.onload()); } });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  async function disputes() {
    render(<App />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Quality" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Quality" }));
    await userEvent.click(await screen.findByRole("button", { name: "Settle 3 disputed" }));
    await screen.findByLabelText("The answer of ben");
  }

  it("corrects a disputed image and comes back to the same place, with the change to undo", async () => {
    await disputes();
    await userEvent.keyboard("{ArrowRight}");
    await screen.findByText("s2");
    await screen.findByRole("button", { name: /keep this/i });
    await userEvent.keyboard("e");
    expect(await screen.findByText("reviewing 100 of the disputes with [y.pt]")).toBeInTheDocument();
    await userEvent.click(screen.getByText("save"));
    expect(await screen.findByText("s2")).toBeInTheDocument();
    expect(screen.getByText("3 left, 1 skipped")).toBeInTheDocument();
    expect(screen.getByText("Saved 100")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^undo/i })).toBeEnabled();
  });

  it("claims nothing when the image was left as it was, and starts anew from the numbers", async () => {
    await disputes();
    await userEvent.keyboard("{ArrowRight}");
    await screen.findByRole("button", { name: /keep this/i });
    await userEvent.keyboard("e");
    await userEvent.click(await screen.findByText("exit"));
    expect(await screen.findByText("s2")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^undo/i })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /← quality/i }));
    await userEvent.click(await screen.findByRole("button", { name: "Settle 3 disputed" }));
    expect(await screen.findByText("s1")).toBeInTheDocument();
    expect(screen.getByText("3 left")).toBeInTheDocument();
  });
});

describe("App: Tools and Dedup", () => {
  it("need a dataset, and say so", async () => {
    remember({ user: anna });
    render(<App />);
    expect(await screen.findByText("Choose a dataset to use the Gallery, Tools, Dedup and Quality.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tools" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Dedup" })).toBeDisabled();
  });

  it("open for the chosen dataset and lead back", async () => {
    remember(full);
    vi.spyOn(api, "trashList").mockResolvedValue({ stems: [] });
    render(<App />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Tools" })).toBeEnabled());
    await userEvent.click(screen.getByRole("button", { name: "Tools" }));
    expect(await screen.findByText("The trash is empty.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /setup/i }));
    expect(await screen.findByText("Hi anna")).toBeInTheDocument();
  });
});
