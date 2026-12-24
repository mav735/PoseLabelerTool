export type Kpt = [number, number, number];
/** Normalized (0-1). `src` identifies the row in the label file; send it back on submit. */
export interface Instance { cx: number; cy: number; w: number; h: number; kpts: Kpt[]; src?: number; }
export interface LabelPayload {
  stem: string; width: number; height: number; instances: Instance[]; lease_id?: number;
  /** Which state of the label file this is; goes back with the decision about it. */
  version?: string;
  /** Rows of the label file that could not be read. Saving an edit removes them. */
  label_error?: string | null;
  /** The file reads fine, but the trainer would skip this image (e.g. a point outside it). */
  label_warning?: string | null;
  /** How much the last pass of a model over the dataset disagreed with this label. */
  flag?: { score: number | null; reason: string } | null;
  /** The label was made by a model and nobody has checked it yet. */
  prelabeled?: boolean;
  /** Somebody was not sure about this image and left it for others. */
  question?: Question | null;
  /** The image that comes after this one, to be fetched in advance. It may still go to somebody else. */
  ahead?: { stem: string; width: number; height: number } | null;
}
/** `at`: ISO time. */
export interface Question { text: string; user: string; at: string; }
export type Task = "all" | "model" | "unsure";
export type Order = "name" | "disputed";
/** What to go through, and in which order. */
export interface Queue { task: Task; order: Order; }
export type Action = "keep" | "drop" | "clear" | "replace" | "edit" | "unsure";

/** One person as the model sees them, in pixels. */
export interface PredPerson { kpts: Kpt[]; box: [number, number, number, number]; conf: number; }

export type ImageStatus = "todo" | "reviewed" | "unsure" | "dropped";
/** One image in the gallery. */
export interface GalleryItem {
  stem: string;
  status: ImageStatus;
  /** Its file is in the trash, so it can be restored. */
  in_trash: boolean;
  prelabeled: boolean;
  instances: Instance[];
  /** From the last pass of a model, higher is worse; null when it had nothing to say. */
  score: number | null;
  question: Question | null;
  /** The latest decision about it that still stands. */
  last: { user: string; action: Action; at: string } | null;
  /** Who has it open right now. */
  open_by: string | null;
}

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

/** How the work on a dataset agrees, for the Quality screen. */
export interface QualityInfo {
  /** Share of the decisions that a second person takes again, 0 to 0.2. */
  share: number;
  checks: { open: number; agreed: number; disputed: number; settled: number };
  people: {
    user_id: number; username: string; done: number;
    keep: number; edit: number; clear: number; drop: number; unsure: number;
    /** Images whose decision by this user somebody else changed later. */
    corrected: number;
    /** Finished second looks with this user, and how many of them agreed. */
    checked: number; agreed: number;
  }[];
  /** Per keypoint: how often two people could be compared, and how often they differed. */
  points: { k: number; compared: number; differ: number }[];
}

export interface CheckAnswer { user: string; action: Action; instances: Instance[]; comment: string; }
export interface CheckInfo {
  id: number; stem: string; width: number; height: number;
  status: "open" | "agreed" | "disputed" | "settled" | "void";
  first: CheckAnswer; second: CheckAnswer;
  /** People that only one answer has, as places in its list; points that differ between the people paired up.
      `d`: distance as a share of the person's size, null when only one of the two has the point. */
  result: { missing: number[]; extra: number[]; points: { first: number; second: number; k: number; d: number | null }[] };
}
export interface CheckRow { id: number; stem: string; first: string; second: string; answered_at: string; }
