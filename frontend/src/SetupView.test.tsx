import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as api from "./api";
import { ApiError } from "./api";
import { SetupView } from "./SetupView";
import type { DatasetInfo, JobInfo } from "./types";

const user = { user_id: 1, username: "alexander" };
const ready: DatasetInfo = { name: "people-v3", repo: null, revision: "main", local: true, ready: true, size_bytes: 4 };
const absent: DatasetInfo = { name: "hands-v1", repo: "a/b", revision: "main", local: false, ready: false, size_bytes: 0 };
const linked: DatasetInfo = { ...ready, repo: "a/b", sync_enabled: true, sync_complete: true };

function setup(props = {}) {
  return render(
    <SetupView user={user} dataset="" model={null} task={null}
      onDataset={vi.fn()} onModel={vi.fn()} onTask={vi.fn()}
      onStart={vi.fn()} onTools={vi.fn()} onDedup={vi.fn()} onSwitchUser={vi.fn()} {...props} />);
}

function datasets(...rows: DatasetInfo[]) { return vi.spyOn(api, "listDatasets").mockResolvedValue(rows); }
function jobs(...list: Partial<JobInfo>[]) {
  return vi.spyOn(api, "listJobs").mockResolvedValue(list.map((j, i) =>
    ({ id: 90 - i, dataset: "hands-v1", type: "download", status: "running", processed: 0, total: 0, ...j }) as JobInfo));
}
const button = (name: string | RegExp) => screen.findByRole("button", { name });

beforeEach(() => {
  vi.restoreAllMocks();
  datasets(ready, absent);
  jobs();
  vi.spyOn(api, "listModels").mockResolvedValue([{ name: "y.pt", path: "y.pt" }]);
  vi.spyOn(api, "stats").mockResolvedValue({ total: 10, done: 2, leased: 0, todo: 8 });
});

describe("SetupView: steps", () => {
  it("locks the model and task steps until a dataset is ready", async () => {
    setup();
    await screen.findByText("people-v3");
    expect(screen.getByTestId("step-model")).toBeDisabled();
    expect(screen.getByTestId("step-task")).toBeDisabled();
  });

  it("unlocks the later steps for the dataset of the last session", async () => {
    setup({ dataset: "people-v3" });
    expect(await screen.findByText("people-v3 · 4 B")).toBeInTheDocument();
    expect(screen.getByTestId("step-task")).toBeEnabled();
    expect(await button(/review all/i)).toBeInTheDocument();
  });

  it("opens an unlocked step from the keyboard", async () => {
    setup({ dataset: "people-v3" });
    await screen.findByText("people-v3 · 4 B");
    screen.getByTestId("step-dataset").focus();
    await userEvent.keyboard("{Enter}");
    expect(await screen.findByText("hands-v1")).toBeInTheDocument();
  });

  it("marks only the choices that were made", async () => {
    setup({ dataset: "people-v3" });
    await screen.findByText("people-v3 · 4 B");
    expect(screen.getByTestId("step-dataset")).toHaveTextContent("✓");
    expect(screen.getByTestId("step-model")).not.toHaveTextContent("✓");
    expect(screen.getByTestId("step-model")).toHaveTextContent("optional");
    expect(screen.getByTestId("step-task")).not.toHaveTextContent("✓");
  });

  it("counts going without a model as a choice", async () => {
    setup({ dataset: "people-v3", model: "", task: "all" });
    await screen.findByText("people-v3 · 4 B");
    expect(screen.getByTestId("step-model")).toHaveTextContent("✓");
    expect(screen.getByTestId("step-model")).toHaveTextContent("no model");
    expect(screen.getByTestId("step-task")).toHaveTextContent("✓");
  });

  it("marks nothing while everything is locked", async () => {
    setup({ model: "y.pt", task: "all" });
    await screen.findByText("people-v3");
    for (const step of ["dataset", "model", "task"]) {
      expect(screen.getByTestId(`step-${step}`)).not.toHaveTextContent("✓");
    }
  });

  it("enables Start only with a ready dataset and a task", async () => {
    const { unmount } = setup({ dataset: "people-v3" });
    await screen.findByText("people-v3 · 4 B");
    expect(await button(/start reviewing/i)).toBeDisabled();
    unmount();
    setup({ dataset: "people-v3", task: "all" });
    await waitFor(async () => expect(await button(/start reviewing/i)).toBeEnabled());
  });
});

describe("SetupView: loading the lists", () => {
  it("says that it is loading, not that there is nothing", () => {
    vi.spyOn(api, "listDatasets").mockReturnValue(new Promise(() => {}));
    setup();
    expect(screen.getByText("Loading datasets…")).toBeInTheDocument();
    expect(screen.queryByText(/no datasets yet/i)).toBeNull();
  });

  it("shows an error with a way to try again", async () => {
    vi.spyOn(api, "listDatasets").mockRejectedValueOnce(new ApiError("/api/datasets", 500, ""))
      .mockResolvedValue([ready]);
    setup({ dataset: "people-v3" });
    expect(await screen.findByText(/could not load the datasets: the server returned an error \(500\)/i)).toBeInTheDocument();
    await userEvent.click(await button("Retry"));
    await screen.findByText("people-v3 · 4 B");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("tells a newcomer what to do when there are no datasets", async () => {
    datasets();
    setup();
    expect(await screen.findByText(/no datasets yet/i)).toBeInTheDocument();
  });

  it("opens step 1 and says why when the last dataset is gone", async () => {
    setup({ dataset: "old-v1", task: "all" });
    expect(await screen.findByText(/old-v1 is no longer on the server/i)).toBeInTheDocument();
    expect(await button("people-v3")).toBeInTheDocument();
    expect(await button(/start reviewing/i)).toBeDisabled();
  });

  it("opens step 1 and says why when the last dataset is not ready", async () => {
    setup({ dataset: "hands-v1" });
    expect(await screen.findByText("hands-v1 cannot be opened: not downloaded.")).toBeInTheDocument();
    expect(screen.queryByText(/hands-v1 ·/)).toBeNull();
  });
});

describe("SetupView: model", () => {
  async function openModels(props = {}) {
    setup({ dataset: "people-v3", ...props });
    await screen.findByText("people-v3 · 4 B");
    await userEvent.click(screen.getByTestId("step-model"));
  }

  it("goes on with or without a model", async () => {
    const onModel = vi.fn();
    await openModels({ onModel });
    await userEvent.click(await button("y.pt"));
    expect(onModel).toHaveBeenLastCalledWith("y.pt");
    expect(screen.getByTestId("step-task")).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(screen.getByTestId("step-model"));
    await userEvent.click(await button(/without a model/i));
    expect(onModel).toHaveBeenLastCalledWith("");
    expect(screen.getByTestId("step-task")).toHaveAttribute("aria-expanded", "true");
  });

  it("shows the chosen one", async () => {
    await openModels({ model: "y.pt" });
    expect(await button("y.pt")).toHaveAttribute("aria-pressed", "true");
  });

  it("clears a model that is gone, and says so", async () => {
    const onModel = vi.fn();
    const { rerender } = setup({ dataset: "people-v3", model: "gone.pt", onModel });
    await waitFor(() => expect(onModel).toHaveBeenCalledWith(null));
    rerender(<SetupView user={user} dataset="people-v3" model={null} task={null}
      onDataset={vi.fn()} onModel={onModel} onTask={vi.fn()} onStart={vi.fn()} onTools={vi.fn()}
      onDedup={vi.fn()} onSwitchUser={vi.fn()} />);
    expect(await screen.findByText(/gone\.pt is no longer on the server/i)).toBeInTheDocument();
  });

  it("keeps the model when the list could not be loaded", async () => {
    vi.spyOn(api, "listModels").mockRejectedValue(new ApiError("/api/models", 500, ""));
    const onModel = vi.fn();
    await openModels({ model: "y.pt", onModel });
    expect(await screen.findByText(/could not load the models/i)).toBeInTheDocument();
    expect(await button("Retry")).toBeInTheDocument();
    expect(onModel).not.toHaveBeenCalled();
  });

  it("says when there are no models", async () => {
    vi.spyOn(api, "listModels").mockResolvedValue([]);
    await openModels();
    expect(await screen.findByText(/no \.pt files/i)).toBeInTheDocument();
  });
});

describe("SetupView: dataset rows", () => {
  it("chooses a ready dataset by mouse or keyboard, never an unready one", async () => {
    const onDataset = vi.fn();
    setup({ onDataset });
    (await button("people-v3")).focus();
    await userEvent.keyboard("{Enter}");
    expect(onDataset).toHaveBeenCalledWith("people-v3");
    await userEvent.click(screen.getByTestId("step-dataset"));
    expect(await button("hands-v1")).toBeDisabled();
  });

  it.each<[string, Partial<DatasetInfo>, RegExp, string | null]>([
    ["local only", { repo: null }, /only on this server/i, null],
    ["never synced", {}, /^a\/b$/, null],
    ["synced", { last_sync: { status: "done", message: "", at: new Date().toISOString() } }, /^synced just now$/i, null],
    ["unsynced", { pending_changes: 1204 }, /^1,204 unsynced$/, "Sync now"],
    ["failed sync", { pending_changes: 3, last_sync: { status: "error", message: "not authorised", at: new Date().toISOString() } },
      /3 unsynced · last sync failed just now: not authorised/i, "Sync now"],
    ["work since the last sync", { pending_changes: 3, last_sync: { status: "done", message: "Sent 5 files.", at: new Date().toISOString() } },
      /^3 unsynced · synced just now$/i, "Sync now"],
    ["sync off", { sync_enabled: false, pending_changes: 3 }, /turned off on the server · 3 unsynced/i, null],
    ["no token", { auth_required: true, pending_changes: 3 }, /no hugging face token.*cannot sync · 3 unsynced/i, null],
    ["diverged", { diverged: true, pending_changes: 3 }, /changed on hugging face.*paused · 3 unsynced/i, "Resolve"],
    ["unlinked", { unlinked: true }, /not linked to a\/b yet/i, "Link to repo"],
  ])("explains a ready dataset: %s", async (_name, over, text, action) => {
    datasets({ ...linked, ...over });
    setup();
    const row = (await screen.findByText("people-v3")).closest("li")!;
    expect(within(row).getByText(text)).toBeInTheDocument();
    expect(within(row).getAllByRole("button").slice(1).map((b) => b.textContent)).toEqual(action ? [action] : []);
  });

  it.each<[string, Partial<DatasetInfo>, RegExp, string | null]>([
    ["not downloaded", {}, /^not downloaded$/i, "Download"],
    ["interrupted", { local: true, sync_complete: false }, /^download incomplete$/i, "Download"],
    ["no images folder", { local: true, repo: null }, /no images\/ folder/i, null],
    ["nowhere", { repo: null }, /no repo to download it from/i, null],
    ["no token", { auth_required: true }, /no hugging face token.*cannot download/i, null],
    ["interrupted, with unsynced work", { local: true, sync_complete: false, unlinked: true, pending_changes: 3 },
      /^download incomplete · not linked to .* · 3 unsynced$/i, "Link to repo"],
  ])("explains a dataset that is not ready: %s", async (_name, over, text, action) => {
    datasets({ ...absent, ...over });
    setup();
    const row = (await screen.findByText("hands-v1")).closest("li")!;
    expect(within(row).getByText(text)).toBeInTheDocument();
    expect(within(row).getAllByRole("button").slice(1).map((b) => b.textContent)).toEqual(action ? [action] : []);
  });

  it("starts a download and shows its progress in words", async () => {
    datasets(absent);
    vi.spyOn(api, "startDatasetDownload").mockImplementation(async () => {
      jobs({ processed: 512, total: 1024, meta: { rate_bps: 100, eta_seconds: 4078 } });
      return { job_id: 5 };
    });
    setup();
    await userEvent.click(await button("Download"));
    expect(await screen.findByText("Downloading 50% · 512 B of 1.0 KB · 100 B/s · 1 h 8 min left")).toBeInTheDocument();
    expect(screen.queryByText(/not downloaded/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
  });

  it("finds a download that was running before the page was opened", async () => {
    datasets(absent);
    jobs({ processed: 250, total: 1000 });
    setup();
    expect(await screen.findByText(/downloading 25%/i)).toBeInTheDocument();
  });

  it("gives the reason of a failed download and offers to retry", async () => {
    datasets(absent);
    jobs({ status: "error", message: "ran out of space at 2.0 GB of 4.0 GB" });
    const download = vi.spyOn(api, "startDatasetDownload").mockResolvedValue({ job_id: 6 });
    setup();
    expect(await screen.findByText(/download failed: ran out of space/i)).toBeInTheDocument();
    await userEvent.click(await button("Retry"));
    expect(download).toHaveBeenCalledWith("hands-v1");
  });

  it("shows the server's sentence when a start is refused", async () => {
    datasets({ ...linked, pending_changes: 3 });
    vi.spyOn(api, "startSync").mockRejectedValue(new ApiError("/x", 409, "a sync is already running"));
    setup();
    await userEvent.click(await button("Sync now"));
    expect(await screen.findByText("Could not start: a sync is already running")).toBeInTheDocument();
  });

  it("follows a sync and then reads the row again", async () => {
    const list = datasets({ ...linked, pending_changes: 3 });
    jobs({ dataset: "people-v3", type: "sync" });
    setup();
    expect(await screen.findByText("Syncing…")).toBeInTheDocument();
    list.mockResolvedValue([linked]);
    jobs({ dataset: "people-v3", type: "sync", status: "done" });
    await waitFor(() => expect(screen.getByText("a/b")).toBeInTheDocument(), { timeout: 3000 });
  });

  it.each([["Resolve", { diverged: true }, /keeps your version of every file that is not synced yet/i],
    ["Link to repo", { unlinked: true }, /your version replaces the one in the repo/i]])(
    "says what %s will do before doing it", async (name, over, text) => {
      datasets({ ...linked, ...over });
      const resolve = vi.spyOn(api, "startResolve").mockResolvedValue({ job_id: 9 });
      const onDataset = vi.fn();
      setup({ onDataset });
      await userEvent.click(await button(name));
      expect(screen.getByText(text)).toBeInTheDocument();
      expect(resolve).not.toHaveBeenCalled();
      await userEvent.click(await button("Cancel"));
      expect(screen.queryByText(text)).toBeNull();
      await userEvent.click(await button(name));
      await userEvent.click(await button(name));
      expect(resolve).toHaveBeenCalledWith("people-v3");
      expect(onDataset).not.toHaveBeenCalled();
    });

  it("shows why resolving failed", async () => {
    datasets({ ...linked, diverged: true });
    jobs({ dataset: "people-v3", type: "resolve", status: "error", message: "repository not found" });
    setup();
    expect(await screen.findByText(/last try failed: repository not found/i)).toBeInTheDocument();
  });

  it("reports what resolving did", async () => {
    const list = datasets({ ...linked, diverged: true });
    const running = { dataset: "people-v3", type: "resolve" as const };
    jobs(running);
    setup();
    expect(await screen.findByText("Comparing with the repo…")).toBeInTheDocument();
    list.mockResolvedValue([linked]);
    jobs({ ...running, status: "done", message: "12 files fetched, 0 removed." });
    expect(await screen.findByText("12 files fetched, 0 removed.", undefined, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByText(/syncing is paused/i)).toBeNull();
  });

  it("passes on a problem with the catalog", async () => {
    datasets({ ...ready, catalog_error: "datasets.yaml: line 3" });
    setup();
    expect(await screen.findByText(/cannot be read: datasets\.yaml: line 3/i)).toBeInTheDocument();
  });
});

describe("SetupView: adding a repo", () => {
  it("accepts a pasted address and names the dataset after the repo", async () => {
    const add = vi.spyOn(api, "addDataset").mockResolvedValue({ ok: true });
    setup();
    await userEvent.type(await screen.findByLabelText(/hugging face repo/i),
      "https://huggingface.co/datasets/anna/poses/tree/main{Enter}");
    expect(add).toHaveBeenCalledWith({ name: "poses", repo: "anna/poses", revision: undefined });
  });

  it("shows the server's sentence and keeps what was typed", async () => {
    vi.spyOn(api, "addDataset").mockRejectedValue(new ApiError("/x", 400, "a repo looks like owner/name"));
    setup();
    await userEvent.type(await screen.findByLabelText(/hugging face repo/i), "nonsense");
    await userEvent.type(screen.getByLabelText(/name \(optional\)/i), "x");
    await userEvent.click(await button("Add repo"));
    expect(await screen.findByText("Could not add it: a repo looks like owner/name")).toBeInTheDocument();
    expect(screen.getByLabelText(/hugging face repo/i)).toHaveValue("nonsense");
  });

  it("does not send an empty form", async () => {
    const add = vi.spyOn(api, "addDataset");
    setup();
    await userEvent.click(await button("Add repo"));
    expect(screen.getByText(/enter a repo/i)).toBeInTheDocument();
    expect(add).not.toHaveBeenCalled();
  });
});
