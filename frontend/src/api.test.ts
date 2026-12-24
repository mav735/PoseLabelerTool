import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { ApiError, cancelJob, dedupRelease, dedupReleaseOnExit, dedupResolve, explain, getPred, imageUrl, isLeased,
         lease, listDatasets, listDisputes, listImages, listModels, listReviewers, login, openImage, startDatasetDownload, startJob,
         startModelDownload, startResolve, startSync, submit, thumbUrl, trashImageUrl, undo } from "./api";
import type { Queue } from "./types";

const all: Queue = { task: "all", order: "name" };

function mockFetchOnce(body: unknown) {
  (globalThis.fetch as unknown) = vi.fn().mockResolvedValue({
    ok: true, json: async () => body,
  });
}

function mockFetchSpy(body: unknown, ok = true, status = 200) {
  const f = vi.fn().mockResolvedValue({ ok, status, json: async () => body });
  (globalThis.fetch as unknown) = f;
  return f;
}

describe("api", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("login posts username and returns user", async () => {
    mockFetchOnce({ user_id: 7, username: "alice" });
    const r = await login("alice");
    expect(r.user_id).toBe(7);
    expect(globalThis.fetch).toHaveBeenCalledWith("/api/login", expect.objectContaining({ method: "POST" }));
    const call = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(JSON.parse(call.body)).toEqual({ username: "alice" });
  });

  it("lease returns payload and isLeased narrows it", async () => {
    mockFetchOnce({ stem: "100", width: 640, height: 640, instances: [], lease_id: 3 });
    const r = await lease("people-v3", { task: "model", order: "name" }, 7);
    expect(isLeased(r)).toBe(true);
    if (isLeased(r)) expect(r.lease_id).toBe(3);
  });

  it("lease empty pool returns {stem:null}", async () => {
    mockFetchOnce({ stem: null });
    const r = await lease("people-v3", all, 7);
    expect(isLeased(r)).toBe(false);
  });

  it("submit posts the action and returns next", async () => {
    mockFetchOnce({ next: null });
    const r = await submit({ dataset: "people-v3", stem: "100", task: "model", user_id: 7, action: "keep" });
    expect(r.next).toBeNull();
    const call = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(JSON.parse(call.body).action).toBe("keep");
  });

  it("imageUrl builds the path", () => {
    expect(imageUrl("people-v3", "100")).toBe("/api/image/100?dataset=people-v3");
  });

  it("listModels GETs /api/models", async () => {
    mockFetchOnce([{ name: "best.pt", path: "best.pt" }]);
    const r = await listModels();
    expect(r[0].path).toBe("best.pt");
    expect(globalThis.fetch).toHaveBeenCalledWith("/api/models", expect.anything());
  });

  it("getPred passes the model, and rejects on error: failing is not seeing nobody", async () => {
    const f = mockFetchSpy({ detail: "image not found" }, false, 404);
    await expect(getPred("people-v3", "100", "best.pt")).rejects.toMatchObject({ status: 404 });
    expect(f.mock.calls[0][0]).toBe("/api/pred/100?dataset=people-v3&model=best.pt");
  });

  it("getPred returns [] without calling fetch when model is empty", async () => {
    const fetchSpy = vi.fn();
    (globalThis.fetch as unknown) = fetchSpy;
    expect(await getPred("people-v3", "100", "")).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("startJob posts dataset+type+params", async () => {
    mockFetchOnce({ id: 1, status: "queued" });
    await startJob("people-v3", "oracle", { model: "m.pt" });
    const call = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0][1];
    expect(JSON.parse(call.body)).toEqual({ dataset: "people-v3", type: "oracle", params: { model: "m.pt" } });
  });

  it.each<[string, () => Promise<unknown>, string, object]>([
    ["dedupResolve", () => dedupResolve(5, 7, "delete_keeper"), "/api/dedup/resolve", { pair_id: 5, user_id: 7, action: "delete_keeper" }],
    ["dedupRelease", () => dedupRelease(5, 7), "/api/dedup/release", { pair_id: 5, user_id: 7 }],
    ["cancelJob", () => cancelJob(5), "/api/jobs/5/cancel", {}],
    ["startResolve", () => startResolve("a b"), "/api/datasets/a%20b/resolve", {}],
    ["undo", () => undo({ dataset: "ds", ...all, user_id: 7 }), "/api/undo",
      { dataset: "ds", task: "all", order: "name", user_id: 7 }],
    ["openImage", () => openImage("ds", "100", 7), "/api/open", { dataset: "ds", stem: "100", user_id: 7 }],
    ["submit with a question", () => submit({ dataset: "ds", stem: "100", user_id: 7, action: "unsure", comment: "who?" }),
      "/api/submit", { dataset: "ds", stem: "100", user_id: 7, action: "unsure", comment: "who?" }],
  ])("%s posts what the server expects", async (_name, call, path, body) => {
    const f = mockFetchSpy({ ok: true });
    await call();
    expect(f.mock.calls[0][0]).toBe(path);
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual(body);
  });

  it("gives a dedup pair back with a beacon, which outlives the page", async () => {
    const sendBeacon = vi.fn();
    vi.stubGlobal("navigator", { sendBeacon });
    dedupReleaseOnExit(5, 7);
    vi.unstubAllGlobals();
    expect(sendBeacon.mock.calls[0][0]).toBe("/api/dedup/release");
    expect(sendBeacon.mock.calls[0][1].type).toBe("application/json");
  });

  it("builds the address of a picture in the trash", () => {
    expect(trashImageUrl("a b", "100")).toBe("/api/trash/image/100?dataset=a%20b");
  });

  it("asks for a page of the gallery, and leaves out the filters that are not set", async () => {
    const f = mockFetchSpy({ total: 0, items: [] });
    await listImages("a b", { status: "", user_id: undefined, action: "keep", q: "1_0%", offset: 60, limit: 60 });
    expect(f.mock.calls[0][0]).toBe("/api/images?dataset=a%20b&action=keep&q=1_0%25&offset=60&limit=60");
  });

  it("escapes names in the addresses of the gallery", async () => {
    expect(thumbUrl("a b", "1#2")).toBe("/api/thumb/1%232?dataset=a%20b");
    const f = mockFetchSpy([]);
    await listReviewers("a b");
    expect(f.mock.calls[0][0]).toBe("/api/reviewers?dataset=a%20b");
  });

  it("sends the dataset and the queue when leasing", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ stem: null }) });
    vi.stubGlobal("fetch", fetchMock);
    await lease("people-v3", { task: "all", order: "disputed" }, 1);
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({ dataset: "people-v3", task: "all", order: "disputed", user_id: 1 });
  });

  it("puts the dataset in the image url", () => {
    expect(imageUrl("people-v3", "100")).toBe("/api/image/100?dataset=people-v3");
  });

  it("lists datasets", async () => {
    const rows = [{ name: "people-v3", repo: null, revision: "main", local: true, ready: true, size_bytes: 4 }];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => rows }));
    await expect(listDatasets()).resolves.toEqual(rows);
  });

  it("posts a dataset download", async () => {
    const f = mockFetchSpy({ job_id: 7 });
    await expect(startDatasetDownload("people-v3")).resolves.toEqual({ job_id: 7 });
    expect(f.mock.calls[0][0]).toBe("/api/datasets/people-v3/download");
  });

  it("url-encodes the dataset name in a download", async () => {
    const f = mockFetchSpy({ job_id: 1 });
    await startDatasetDownload("a b");
    expect(f.mock.calls[0][0]).toBe("/api/datasets/a%20b/download");
  });

  it("posts a model download", async () => {
    const f = mockFetchSpy({ job_id: 9 });
    await expect(startModelDownload("yolo")).resolves.toEqual({ job_id: 9 });
    expect(f.mock.calls[0][0]).toBe("/api/models/yolo/download");
  });

  it("throws when a download is refused", async () => {
    mockFetchSpy({}, false, 409);
    await expect(startDatasetDownload("busy")).rejects.toThrow();
  });

  it("posts a sync", async () => {
    const f = mockFetchSpy({ job_id: 3 });
    await expect(startSync("people-v3")).resolves.toEqual({ job_id: 3 });
    expect(f.mock.calls[0][0]).toBe("/api/datasets/people-v3/sync");
  });

  it("url-encodes the dataset name in a sync", async () => {
    const f = mockFetchSpy({ job_id: 1 });
    await startSync("a b");
    expect(f.mock.calls[0][0]).toBe("/api/datasets/a%20b/sync");
  });

  it("throws when a sync is refused", async () => {
    mockFetchSpy({}, false, 409);
    await expect(startSync("busy")).rejects.toThrow();
  });
});

describe("disputes", () => {
  it("are fetched page by page, to the end", async () => {
    const rows = [1, 2, 3].map((id) => ({ id }));
    const f = vi.fn(async (path: string) => {
      const from = Number(new URL(path, "http://x").searchParams.get("offset"));
      return { ok: true, json: async () => ({ total: 3, items: rows.slice(from, from + 2) }) };
    });
    vi.stubGlobal("fetch", f);
    expect(await listDisputes("a b")).toEqual(rows);
    expect(f.mock.calls.map(([path]) => path)).toEqual([
      "/api/checks?dataset=a%20b&status=disputed&offset=0", "/api/checks?dataset=a%20b&status=disputed&offset=2"]);
  });

  it("are not asked for without end when the list has become shorter", async () => {
    const f = vi.fn(async () => ({ ok: true, json: async () => ({ total: 3, items: [] }) }));
    vi.stubGlobal("fetch", f);
    expect(await listDisputes("ds")).toEqual([]);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe("failures", () => {
  afterEach(() => vi.useRealTimers());

  it("carry the status and the server's sentence", async () => {
    mockFetchSpy({ detail: "a sync is already running" }, false, 409);
    const e = await startSync("busy").catch((x) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 409, detail: "a sync is already running" });
    expect(explain(e)).toBe("a sync is already running");
  });

  it("do not show a validation list or an HTML page to the user", async () => {
    mockFetchSpy({ detail: [{ loc: ["body", "username"], msg: "too long" }] }, false, 422);
    expect(explain(await login("x").catch((e) => e))).toBe("The server returned an error (422).");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false, status: 502, json: async () => { throw new SyntaxError("<html>"); } }));
    expect(explain(await login("x").catch((e) => e))).toBe("The server returned an error (502).");
  });

  it("say so when there is no answer", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    const e = await login("x").catch((x) => x);
    expect(e).toMatchObject({ status: 0 });
    expect(explain(e)).toBe("The server did not answer.");
  });

  it("give up on a server that hangs, later for a call that may scan a dataset", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_path: string, init: RequestInit) => new Promise((_ok, no) =>
      init.signal!.addEventListener("abort", () => no(new DOMException("aborted", "AbortError"))))));
    const caught = vi.fn();
    void login("x").catch(caught);
    const leasing = vi.fn();
    void lease("ds", all, 1).catch(leasing);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(explain(caught.mock.calls[0][0])).toBe("The server took too long to answer.");
    expect(leasing).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(570_000);
    expect(leasing).toHaveBeenCalled();
  });

  it("do not leak programming errors to the user", () => {
    expect(explain(new TypeError("x is undefined"))).toBe("Something went wrong.");
  });
});
