import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "./App";
import * as api from "./api";
import type { Leased } from "./api";

// The review screen has its own tests; here only its contract with the shell matters.
vi.mock("./ReviewView", () => ({
  ReviewView: (p: { first: Leased; model?: string; onExhausted: (held?: number) => void;
                    onExit: () => void; onUnauthorized: () => void }) => (
    <div>
      <p>reviewing {p.first.stem} with [{p.model}]</p>
      <button onClick={() => p.onExhausted()}>exhaust</button>
      <button onClick={() => p.onExhausted(3)}>exhaust held</button>
      <button onClick={p.onExit}>exit</button>
      <button onClick={p.onUnauthorized}>unauthorized</button>
    </div>
  ),
}));

const dataset = { name: "people-v3", repo: null, revision: "main", local: true, ready: true, size_bytes: 1 };
const leased: Leased = { stem: "100", width: 4, height: 4, instances: [], lease_id: 3 };
const anna = { user_id: 1, username: "anna" };

function remember(session: object) { localStorage.setItem("plt.session", JSON.stringify(session)); }
const full = { user: anna, dataset: "people-v3", model: "y.pt", task: "all" };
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
  vi.spyOn(api, "stats").mockResolvedValue({ total: 10, done: 0, leased: 0, todo: 10 });
});

describe("App: session", () => {
  it("goes from login to the first image", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.type(screen.getByLabelText(/username/i), "anna");
    await user.click(screen.getByRole("button", { name: /log in/i }));
    await user.click(await screen.findByRole("button", { name: "people-v3" }));
    await user.click(await screen.findByRole("button", { name: /without a model/i }));
    await user.click(await screen.findByRole("button", { name: /review all/i }));
    await start();
    expect(await screen.findByText("reviewing 100 with []")).toBeInTheDocument();
    expect(api.lease).toHaveBeenCalledWith("people-v3", "all", 1);
  });

  it("keeps the user and the choices over a reload", async () => {
    remember(full);
    render(<App />);
    expect(await screen.findByText("Hi anna")).toBeInTheDocument();
    expect(await screen.findByText("people-v3 · 1 B")).toBeInTheDocument();
    await start();
    expect(await screen.findByText("reviewing 100 with [y.pt]")).toBeInTheDocument();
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
    expect(JSON.parse(localStorage.getItem("plt.session")!)).toMatchObject({ user: null, dataset: "people-v3" });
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
    expect(await screen.findByText(/no images left in “Review all”/i)).toBeInTheDocument();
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

  it("undoes the last action and opens that image", async () => {
    vi.spyOn(api, "undo").mockResolvedValue({ ...leased, stem: "099", undone: "drop" });
    render(<App />);
    await start();
    await userEvent.click(await screen.findByText("exhaust"));
    await userEvent.click(screen.getByRole("button", { name: /undo last/i }));
    expect(await screen.findByText(/reviewing 099/)).toBeInTheDocument();
    expect(api.undo).toHaveBeenCalledWith({ dataset: "people-v3", task: "all", user_id: 1 });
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

  it("comes back to the setup when the user leaves the review", async () => {
    render(<App />);
    await start();
    await userEvent.click(await screen.findByText("exit"));
    expect(await screen.findByText("Hi anna")).toBeInTheDocument();
  });
});

describe("App: Tools and Dedup", () => {
  it("need a dataset, and say so", async () => {
    remember({ user: anna });
    render(<App />);
    expect(await screen.findByText("Choose a dataset to use Tools and Dedup.")).toBeInTheDocument();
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
