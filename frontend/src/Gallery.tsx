import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ApiError, explain, listImages, listReviewers, openImage, release, trashRestore, undo, type Leased,
} from "./api";
import { undoProblem } from "./Finished";
import { plural } from "./format";
import { GalleryTile } from "./GalleryTile";
import { useHotkeys } from "./hotkeys";
import { useSlow } from "./hooks";
import { Problem } from "./Problem";
import type { Action, GalleryItem, ImageStatus } from "./types";

type User = { user_id: number; username: string };

interface Filters {
  status: ImageStatus | "";
  user: User | null;
  action: Action | "";
  q: string;
  sort: "name" | "recent" | "disputed";
}

/** Where somebody is in the gallery. The app keeps it while an image is open. */
export interface Place {
  filters: Filters;
  page: number;
  /** The tile that has, or had, the focus. `stem` is "" before the first one. */
  cursor: { stem: string; at: number };
  scroll: number;
  /** The last answer, and the question it belongs to. */
  shown: { key: string; total: number; items: GalleryItem[] } | null;
}

const NO_FILTERS: Filters = { status: "", user: null, action: "", q: "", sort: "name" };
export const GALLERY_START: Place = {
  filters: NO_FILTERS, page: 0, cursor: { stem: "", at: 0 }, scroll: 0, shown: null,
};

const PAGE = 60;
const TYPING_MS = 250;

const STATUSES: [ImageStatus | "", string, string][] = [
  ["", "All", "Everything that is not dropped"],
  ["todo", "To do", "Nobody has reviewed it yet"],
  ["reviewed", "Reviewed", "Somebody has decided"],
  ["unsure", "Questions", "Somebody was not sure"],
  ["dropped", "Dropped", "In the trash"],
];
// Dropped and "not sure" have a status of their own.
const ACTIONS: [Action | "", string][] = [
  ["", "Any decision"], ["keep", "Kept"], ["edit", "Edited"], ["clear", "Cleared"], ["replace", "Replaced"],
];
const SORTS: [Filters["sort"], string][] = [
  ["name", "Sorted by name"], ["recent", "Latest first"], ["disputed", "Disputed first"],
];

/** Every image of a dataset with its labels, to find one and open it again. */
export function Gallery({ user, dataset, done = "", sure = true, place, onPlace, onReview, onBack, onUnauthorized }: {
  user: User;
  dataset: string;
  /** What was just done to the image that was open; it can be undone if it is `sure` that it worked. */
  done?: string; sure?: boolean;
  place: Place; onPlace: (next: Partial<Place>) => void;
  /** An image was leased and is to be opened. */
  onReview: (first: Leased) => void;
  onBack: () => void; onUnauthorized: () => void;
}) {
  const { filters, page, cursor, shown } = place;
  const key = JSON.stringify([filters, page]);
  const items = shown?.items ?? [];
  const old = shown !== null && shown.key !== key;     // still the answer to the question before

  const [people, setPeople] = useState<User[]>([]);
  const [loadError, setLoadError] = useState("");
  const [line, setLine] = useState({ text: done, undo: sure && done !== "" });
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState("");                 // the stem, or "undo"
  const busyRef = useRef(false);
  const alive = useRef(true);
  const asked = useRef(0);                              // newest request; older answers are dropped
  const typing = useRef(false);
  const scroller = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLUListElement>(null);
  const refocus = useRef(false);

  const cells = () => [...grid.current?.querySelectorAll<HTMLElement>("li button") ?? []];
  const found = items.findIndex((i) => i.stem === cursor.stem);
  // An image that has left the page hands the focus to the one in its place.
  const active = found >= 0 ? found : Math.max(0, Math.min(cursor.at, items.length - 1));

  const load = useCallback(async () => {
    const mine = ++asked.current;
    setLoadError("");
    try {
      const q = filters.q.trim().replace(/\.(jpe?g|png|bmp|webp|txt)$/i, "");
      const got = await listImages(dataset, {
        status: filters.status, user_id: filters.user?.user_id, action: filters.action, q, sort: filters.sort,
        offset: page * PAGE, limit: PAGE,
      });
      if (mine !== asked.current) return;
      const last = Math.max(0, Math.ceil(got.total / PAGE) - 1);
      if (page > last) { onPlace({ page: last }); return; }   // other people's work made the list shorter
      refocus.current = Boolean(grid.current?.contains(document.activeElement));
      onPlace({ shown: { key, ...got } });
    } catch (e) {
      if (mine !== asked.current) return;
      if (e instanceof ApiError && e.status === 401) onUnauthorized();
      else setLoadError(`Could not load the images: ${explain(e)}`);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataset, key]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), typing.current ? TYPING_MS : 0);
    typing.current = false;
    return () => { window.clearTimeout(timer); asked.current++; };
  }, [load]);

  useEffect(() => {
    alive.current = true;
    listReviewers(dataset).then((all) => { if (alive.current) setPeople(all); }, () => { /* the filter stays empty */ });
    return () => { alive.current = false; };
  }, [dataset]);

  // Back from an image: the same place, with the same tile in focus.
  useLayoutEffect(() => {
    scroller.current!.scrollTop = place.scroll;
    if (cursor.stem) cells()[active]?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    if (!grid.current?.contains(document.activeElement)) (cells()[active] ?? scroller.current)?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown]);

  /** Another question: its answer starts at the top. */
  function ask(next: Partial<Filters>, to = 0) {
    setProblem("");
    onPlace({ filters: { ...filters, ...next }, page: to, cursor: GALLERY_START.cursor });
    scroller.current!.scrollTop = 0;
  }

  async function run(what: string, work: () => Promise<void>, failed: (e: unknown) => string) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(what);
    setProblem("");
    if (!line.undo) setLine({ text: "", undo: false });
    try {
      await work();
    } catch (e) {
      if (!alive.current) return;
      if (e instanceof ApiError && e.status === 401) { onUnauthorized(); return; }
      setProblem(failed(e));
      void load();                                     // it is not as the page shows it
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }

  const rememberScroll = () => onPlace({ scroll: scroller.current!.scrollTop });

  function review(first: Leased) {
    if (!alive.current) { release(first.lease_id).catch(() => {}); return; }   // left in the meantime
    rememberScroll();
    onReview(first);
  }

  const open = (stem: string) => void run(stem, async () => review(await openImage(dataset, stem, user.user_id)),
    (e) => `Could not open ${stem}: ${explain(e)}`);

  const restore = (stem: string) => void run(stem, async () => {
    const { ok } = await trashRestore(dataset, stem);
    if (!ok) throw new ApiError("/api/trash/restore", 409, "it is not in the trash any more");
    if (!alive.current) return;
    setLine({ text: `Restored ${stem}`, undo: false });
    await load();
  }, (e) => `Could not restore ${stem}: ${explain(e)}`);

  const undoLast = () => void run("undo", async () => review(await undo({ dataset, user_id: user.user_id })), (e) => {
    // Without an answer it may have worked, and a second one would take back the action before.
    setLine({ text: "", undo: false });
    return undoProblem(e);
  });
  useHotkeys([{ key: "u", run: undoLast }, { key: "z", ctrl: true, run: undoLast }], line.undo);

  function onKeyDown(e: React.KeyboardEvent) {
    // Alt+Left is "back" in the browser, and so on.
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const all = cells(), at = all.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    const rows = [...grid.current!.children] as HTMLElement[];
    const wrap = rows.findIndex((li) => li.offsetTop > rows[0].offsetTop);
    const columns = wrap < 0 ? rows.length : wrap;
    const to = {
      ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: all.length - 1, ArrowUp: at - columns,
      // From above the gaps of the last row, to its end.
      ArrowDown: Math.floor(at / columns) < Math.floor((all.length - 1) / columns) ? Math.min(at + columns, all.length - 1) : -1,
    }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    all[to]?.focus();
  }

  const total = shown?.total ?? 0;
  const pages = Math.ceil(total / PAGE);
  const first = page * PAGE;
  const filtered = Boolean(filters.status || filters.user || filters.action || filters.q.trim());
  const names = filters.user && !people.some((p) => p.user_id === filters.user!.user_id) ? [filters.user, ...people] : people;
  const waiting = !loadError && (shown === null || old);
  const nothing = loadError !== "" && (old || items.length === 0);   // not even an answer from before
  const slow = useSlow(waiting);
  const count = waiting ? "Loading images…"
    : total === 0 ? ""
    : pages === 1 ? plural(total, "image")
    : `${(first + 1).toLocaleString("en")}–${(first + items.length).toLocaleString("en")} of ${plural(total, "image")}`;

  return (
    <div className="gallery">
      <div className="gallery-head">
        <button className="btn small" onClick={() => { rememberScroll(); onBack(); }}>← Setup</button>
        <h2>Gallery</h2>
        <span className="muted gallery-dataset" title={dataset}>{dataset}</span>
        <div className="view-control" role="group" aria-label="Status">
          {STATUSES.map(([value, name, title]) => (
            <button key={value} type="button" className={filters.status === value ? "active" : ""} title={title}
                    aria-pressed={filters.status === value} onClick={() => ask({ status: value })}>{name}</button>
          ))}
        </div>
        <div className="gallery-filters">
          <select aria-label="Reviewed by" title="Reviewed by" value={filters.user?.user_id ?? ""}
                  onChange={(e) => ask({ user: names.find((p) => String(p.user_id) === e.target.value) ?? null })}>
            <option value="">Anybody</option>
            {names.map((p) => <option key={p.user_id} value={p.user_id}>{p.username}</option>)}
          </select>
          <select aria-label="Decision" title="Decision" value={filters.action} onChange={(e) => ask({ action: e.target.value as Action | "" })}>
            {ACTIONS.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </select>
          <select aria-label="Order" title="Order" value={filters.sort} onChange={(e) => ask({ sort: e.target.value as Filters["sort"] })}>
            {SORTS.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </select>
          <input type="search" aria-label="Part of a file name" placeholder="Part of a file name" value={filters.q}
                 spellCheck={false} autoComplete="off"
                 onChange={(e) => { typing.current = true; ask({ q: e.target.value }); }} />
        </div>
      </div>

      <div className="gallery-scroll" ref={scroller} tabIndex={-1} aria-busy={waiting}>
        {nothing ? (
          <div className="gallery-empty"><Problem text={loadError} onRetry={() => void load()} /></div>
        ) : items.length > 0 ? (
          <ul className={`tiles${old ? " old" : ""}`} ref={grid} onKeyDown={onKeyDown}>
            {items.map((item, i) => (
              <GalleryTile key={item.stem} dataset={dataset} item={item} active={i === active} busy={busy === item.stem}
                onFocus={() => onPlace({ cursor: { stem: item.stem, at: i } })}
                onOpen={() => open(item.stem)} onRestore={() => restore(item.stem)} />
            ))}
          </ul>
        ) : waiting ? (
          <ul className="tiles coming" aria-hidden="true">
            {Array.from({ length: 24 }, (_, i) => (
              <li key={i} className="tile"><span className="tile-pic skeleton" /><span className="tile-ghost skeleton" /></li>
            ))}
          </ul>
        ) : (
          <div className="gallery-empty" role="status">
            <p>{filtered ? "No image fits these filters." : "There are no images here."}</p>
            {filtered && <button className="btn" onClick={() => ask({ ...NO_FILTERS, sort: filters.sort })}>Clear the filters</button>}
          </div>
        )}
      </div>

      <div className="gallery-foot">
        <div className="gallery-line">
          {problem && <Problem text={problem} />}
          {loadError && !nothing && <Problem text={loadError} onRetry={() => void load()} />}
          {slow && <p role="status">A dataset that is opened for the first time gets scanned, which can take a minute.</p>}
          {line.text && (
            <p role="status">
              <span>{line.text}</span>
              {line.undo && (
                <button className="btn small" aria-disabled={busy !== ""} onClick={(e) => { if (e.detail < 2) undoLast(); }}>
                  {busy === "undo" ? "Undoing…" : <>Undo <kbd>U</kbd></>}
                </button>
              )}
            </p>
          )}
        </div>
        <div className="pager" hidden={nothing}>
          {pages > 1 && <button className="btn small" disabled={page === 0} onClick={() => ask({}, page - 1)}>Previous</button>}
          <span className="muted num" role="status">{count}</span>
          {pages > 1 && <button className="btn small" disabled={page >= pages - 1} onClick={() => ask({}, page + 1)}>Next</button>}
        </div>
      </div>
    </div>
  );
}
