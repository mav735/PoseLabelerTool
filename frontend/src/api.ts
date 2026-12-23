import type { Action, DatasetInfo, Instance, JobInfo, Kpt, LabelPayload, Task } from "./types";

export type Leased = LabelPayload & { lease_id: number };
/** `held`: images of this task that other people have open right now. */
export type LeaseResp = Leased | { stem: null; held?: number };

/** A failed request. `status` is 0 when no answer came: offline, or timed out.
    `detail` is the server's own explanation, fit to show to the user. */
export class ApiError extends Error {
  constructor(readonly path: string, readonly status: number, readonly detail: string) {
    super(`${path} -> ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "ApiError";
  }
}

/** What to tell the user about a failure, whatever was thrown. */
export function explain(e: unknown): string {
  if (!(e instanceof ApiError)) return "Something went wrong.";
  if (e.detail) return e.detail;
  return e.status === 0 ? "The server did not answer." : `The server returned an error (${e.status}).`;
}

const TIMEOUT_MS = 30_000;
// The first request for a dataset scans it, which takes a while on a big one;
// the first prediction loads the model.
const SLOW_MS = 600_000;

async function request<T>(path: string, init?: RequestInit, timeoutMs = TIMEOUT_MS): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetch(path, { ...init, signal: ctl.signal });
    } catch {
      throw new ApiError(path, 0, ctl.signal.aborted ? "The server took too long to answer." : "");
    }
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { detail?: unknown } | null;
      throw new ApiError(path, res.status, typeof body?.detail === "string" ? body.detail : "");
    }
    return await res.json() as T;
  } finally {
    clearTimeout(timer);
  }
}

function post<T>(path: string, body: unknown, timeoutMs?: number): Promise<T> {
  return request<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, timeoutMs);
}

const q = encodeURIComponent;

export function login(username: string) {
  return post<{ user_id: number; username: string }>("/api/login", { username });
}

export function lease(dataset: string, task: Task, user_id: number) {
  return post<LeaseResp>("/api/lease", { dataset, task, user_id }, SLOW_MS);
}

export function isLeased(r: LeaseResp): r is Leased {
  return r.stem !== null;
}

/** `ok: false` means the image is no longer yours: someone else has it, or finished it. */
export function heartbeat(lease_id: number) {
  return post<{ ok: boolean }>("/api/heartbeat", { lease_id });
}

/** Pixel coordinates. `src` and `box` as in InstanceIn in backend/app/schemas.py. */
export interface SubmitInstance { kpts: Kpt[]; box?: [number, number, number, number] | null; src?: number | null; }

export function submit(body: {
  dataset: string; stem: string; task: Task; user_id: number; action: Action;
  instances?: SubmitInstance[];
}) {
  return post<{ next: Leased | null; held?: number }>("/api/submit", body);
}

/** Reverts this user's latest action and leases that image again. 404: nothing to undo. */
export function undo(body: { dataset: string; task: Task; user_id: number; lease_id?: number }) {
  return post<Leased & { undone: Action }>("/api/undo", body);
}

export function release(lease_id: number) {
  return post<{ ok: boolean }>("/api/release", { lease_id });
}

/** For `pagehide`: a normal request is cancelled when the page goes away. */
export function releaseOnExit(lease_id: number): void {
  const body = new Blob([JSON.stringify({ lease_id })], { type: "application/json" });
  navigator.sendBeacon?.("/api/release", body);
}

export function imageUrl(dataset: string, stem: string): string {
  return `/api/image/${q(stem)}?dataset=${q(dataset)}`;
}

export function getLabel(dataset: string, stem: string) {
  return request<LabelPayload>(`/api/label/${q(stem)}?dataset=${q(dataset)}`);
}

export function stats(dataset: string, task: Task) {
  return request<{ total: number; done: number; leased: number; todo: number }>(
    `/api/stats?dataset=${q(dataset)}&task=${task}`, undefined, SLOW_MS);
}

export function listModels() {
  return request<{ name: string; path: string }[]>("/api/models");
}

/** Pixel coordinates. Rejects on failure: "the model failed" is not "the model saw nobody". */
export async function getPred(dataset: string, stem: string, model: string): Promise<{ kpts: Kpt[] }[]> {
  if (!model) return [];
  return request(`/api/pred/${q(stem)}?dataset=${q(dataset)}&model=${q(model)}`, undefined, SLOW_MS);
}

export function startJob(dataset: string, type: "oracle" | "dedup", params: Record<string, unknown>) {
  return post<{ id: number; status: string }>("/api/jobs", { dataset, type, params });
}

export function jobStatus(id: number) {
  return request<JobInfo>(`/api/jobs/${id}`);
}

/** Unfinished jobs first, then the most recent ones. */
export function listJobs() {
  return request<JobInfo[]>("/api/jobs");
}

export function cancelJob(id: number) {
  return post<{ ok: boolean }>(`/api/jobs/${id}/cancel`, {});
}

export interface DedupPair {
  id: number | null; keeper?: string; dup?: string; diff?: number; remaining?: number;
  /** Whether a person has already reviewed that image. */
  keeper_approved?: boolean; dup_approved?: boolean;
}

export function dedupNext(dataset: string, user_id: number) {
  return post<DedupPair>("/api/dedup/next", { dataset, user_id }, SLOW_MS);
}

export function dedupResolve(pair_id: number, user_id: number, action: "delete" | "delete_keeper" | "keep") {
  // deleted: null when nothing had to go, because the image was gone already.
  return post<{ ok: boolean; deleted: string | null }>("/api/dedup/resolve", { pair_id, user_id, action });
}

export function dedupRelease(pair_id: number, user_id: number) {
  return post<{ ok: boolean }>("/api/dedup/release", { pair_id, user_id });
}

/** As `releaseOnExit`, for a dedup pair. */
export function dedupReleaseOnExit(pair_id: number, user_id: number): void {
  const body = new Blob([JSON.stringify({ pair_id, user_id })], { type: "application/json" });
  navigator.sendBeacon?.("/api/dedup/release", body);
}

export function trashList(dataset: string) {
  return request<{ stems: string[] }>(`/api/trash?dataset=${q(dataset)}`);
}

export function trashImageUrl(dataset: string, stem: string): string {
  return `/api/trash/image/${q(stem)}?dataset=${q(dataset)}`;
}

export function trashRestore(dataset: string, stem: string) {
  return post<{ ok: boolean }>("/api/trash/restore", { dataset, stem });
}

export function listDatasets() {
  return request<DatasetInfo[]>("/api/datasets", undefined, SLOW_MS);
}

export function addDataset(body: { name: string; repo?: string; revision?: string }) {
  return post<{ ok: boolean }>("/api/datasets", body);
}

export function startDatasetDownload(name: string) {
  return post<{ job_id: number }>(`/api/datasets/${q(name)}/download`, {});
}

export function startSync(name: string) {
  return post<{ job_id: number }>(`/api/datasets/${q(name)}/sync`, {});
}

/** Bring in what changed on the hub, keep local unsynced work, and allow syncing again. */
export function startResolve(name: string) {
  return post<{ job_id: number }>(`/api/datasets/${q(name)}/resolve`, {});
}

export function listPending(name: string) {
  return request<{ count: number; changes: { path: string; op: string; age_seconds: number }[] }>(
    `/api/datasets/${q(name)}/pending`);
}

export function startModelDownload(name: string) {
  return post<{ job_id: number }>(`/api/models/${q(name)}/download`, {});
}

export type { Instance };
