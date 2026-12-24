/** 1536 -> "1.5 KB" */
export function human(bytes: number): string {
  if (!bytes) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0, n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
}

/** 4078 -> "1 h 8 min" */
export function duration(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))} s`;
  const min = Math.round(seconds / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h >= 48) return `${Math.round(h / 24)} days`;
  return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
}

/** How long ago a server timestamp was. */
export function ago(iso: string, now = Date.now()): string {
  const s = (now - Date.parse(iso)) / 1000;
  if (!(s >= 60)) return "just now";       // also a server clock slightly ahead
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 48 * 3600) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} days ago`;
}

/** "1 pair", "2 pairs" */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString("en")} ${n === 1 ? one : many}`;
}

/** 9 of 50 -> "18%". Never "0%" for a few or "100%" for almost all, and "–" when there was nothing to count. */
export function share(n: number, of: number): string {
  if (of <= 0) return "–";
  const pct = (n / of) * 100;
  if (n > 0 && pct < 1) return "<1%";
  if (n < of && pct > 99) return ">99%";
  return `${Math.round(pct)}%`;
}

/** A number as people type it, "0,3" included. NaN when it is not one. */
export function parseNumber(text: string): number {
  const t = text.trim().replace(",", ".");
  return /^\d*\.?\d+$/.test(t) ? Number(t) : NaN;
}

const HUB_PAGE = new RegExp("^(?:https?://)?(?:www\\.)?(?:huggingface\\.co|hf\\.co)/datasets/"
  + "([^/?#\\s]+/[^/?#\\s]+)(?:/(?:tree|blob|resolve)/([^/?#\\s]+))?", "i");

/** Accepts what people paste: "owner/name", or the address of a dataset page. */
export function parseRepo(text: string): { repo: string; revision?: string } {
  const t = text.trim();
  const m = HUB_PAGE.exec(t);
  if (!m) return { repo: t };
  return m[2] && m[2] !== "main"
    ? { repo: m[1], revision: decodeURIComponent(m[2]) } : { repo: m[1] };
}
