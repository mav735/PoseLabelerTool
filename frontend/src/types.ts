export type Kpt = [number, number, number];
/** Normalized (0-1). `src` identifies the row in the label file; send it back on submit. */
export interface Instance { cx: number; cy: number; w: number; h: number; kpts: Kpt[]; src?: number; }
export interface LabelPayload {
  stem: string; width: number; height: number; instances: Instance[]; lease_id?: number;
  /** Rows of the label file that could not be read. Saving an edit removes them. */
  label_error?: string | null;
  /** The file reads fine, but the trainer would skip this image (e.g. a point outside it). */
  label_warning?: string | null;
  /** Why the oracle put this image into the "bad" task. */
  flag?: { score: number | null; reason: string } | null;
}
export type Task = "bad" | "model" | "all";
export type Action = "keep" | "drop" | "clear" | "replace" | "edit";
export type View = 0 | 1 | 2 | 3;

export interface DatasetInfo {
  name: string;
  repo: string | null;
  revision: string;
  local: boolean;
  ready: boolean;
  sync_complete?: boolean;
  size_bytes: number;
  catalog_error?: string;
  auth_required?: boolean;
  pending_changes?: number;
  diverged?: boolean;
  /** On disk and in the catalog with a repo, but never matched against that repo. */
  unlinked?: boolean;
  sync_enabled?: boolean;
  last_sync?: { status: JobStatus; message: string; at: string } | null;
}

export type JobStatus = "queued" | "running" | "done" | "error" | "canceled";

export interface JobInfo {
  id: number;
  dataset: string;
  type: "oracle" | "dedup" | "download" | "model_download" | "sync" | "resolve";
  status: JobStatus;
  processed: number;
  total: number;
  message?: string;
  result?: Record<string, unknown>;
  meta?: { rate_bps?: number; eta_seconds?: number | null; files_done?: number; files_total?: number };
}
