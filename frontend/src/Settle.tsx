import { useCallback, useEffect, useRef, useState } from "react";
import { ActionButton } from "./ActionButton";
import {
  ApiError, explain, getCheck, imageUrl, listDisputes, openImage, release, settleCheck, undo, type Leased,
} from "./api";
import { undoProblem } from "./Finished";
import { useFetched } from "./fetched";
import { plural } from "./format";
import { useHotkeys } from "./hotkeys";
import { useImage } from "./image";
import { Notices, type Notice } from "./Notices";
import { Problem } from "./Problem";
import { SettlePair } from "./SettlePair";
import type { CheckRow } from "./types";

/** Where somebody is among the disputes. The app keeps it while one of the images is open. */
export interface SettlePlace {
  /** Passed over without a decision, in this order. */
  skipped: number[];
  /** The one to show. Null, or not there any more: the first that is not skipped. */
  at: number | null;
  /** What was done last. */
  last: string;
  /** How many decisions from this screen can be taken back. */
  undo: number;
}
export const SETTLE_START: SettlePlace = { skipped: [], at: null, last: "", undo: 0 };

/** Nobody has judged a pair sooner than this: it is the second press of a double one. */
const SEEN_MS = 300;

/** Why there is nothing to settle here any more. Null: it is something else that failed. */
function gone(e: unknown): string | null {
  if (!(e instanceof ApiError)) return null;
  return e.status === 409 ? explain(e) : e.status === 404 ? "the second answer was taken back." : null;
}

/** The images two people did not agree about, one after the other. */
export function Settle({ user, dataset, place, onPlace, onReview, onBack, onUnauthorized }: {
  user: { user_id: number; username: string };
  dataset: string;
  place: SettlePlace; onPlace: (next: Partial<SettlePlace>) => void;
  /** An image was leased and is to be opened. */
  onReview: (first: Leased) => void;
  onBack: () => void; onUnauthorized: () => void;
}) {
  const [rows, setRows] = useState<CheckRow[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  // Goes up when what was fetched before may not be true any more.
  const [round, setRound] = useState(0);
  const busyRef = useRef(false);
  const alive = useRef(true);
  const asked = useRef(0);                              // newest request; older answers are dropped
  const seen = useRef(0);                               // when the pair on the screen came up

  const isSkipped = (id: number) => place.skipped.includes(id);
  const open = rows?.filter((r) => !isSkipped(r.id)) ?? [];
  const current = rows?.find((r) => r.id === place.at) ?? open[0] ?? null;
  const next = open.find((r) => r !== current);
  const skipped = rows?.filter((r) => isSkipped(r.id)).length ?? 0;

  const keyOf = (id: number) => `${round} ${id}`;
  const { answer, retry, ahead } = useFetched(current && keyOf(current.id), () => getCheck(current!.id), 3);
  const { picture, retry: retryPicture, ahead: pictureAhead } = useImage(current ? imageUrl(dataset, current.stem) : null);
  const check = answer.value;
  const ready = check?.status === "disputed" && picture.status === "ready";

  const load = useCallback(async (): Promise<CheckRow[] | null> => {
    const mine = ++asked.current;
    setLoading(true);
    setLoadError("");
    try {
      const got = await listDisputes(dataset);
      if (mine !== asked.current) return null;
      setRows(got);
      return got;
    } catch (e) {
      if (mine !== asked.current) return null;
      setRows(null);
      setLoadError(`Could not load the disputes: ${explain(e)}`);
      return null;
    } finally {
      if (mine === asked.current) setLoading(false);
    }
  }, [dataset]);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => { alive.current = false; asked.current++; };
  }, [load]);

  useEffect(() => { if (ready) seen.current = Date.now(); }, [ready, check]);

  useEffect(() => {
    if (!ready || !next) return;
    ahead(keyOf(next.id), () => getCheck(next.id));
    pictureAhead(imageUrl(dataset, next.stem));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, next?.id]);

  /** On to the next one. At the end the server may have new ones. */
  function goOn(all: CheckRow[], skip: number[]) {
    onPlace({ skipped: skip, at: null });
    if (all.every((r) => skip.includes(r.id))) void load();
  }

  const pass = ({ id }: CheckRow) => goOn(rows!, [...place.skipped.filter((s) => s !== id), id]);

  function passOver(row: CheckRow, why: string) {
    setNotice({ tone: "warn", text: `${row.stem} was passed over: ${why}` });
    pass(row);
    void load();
  }

  useEffect(() => {
    const why = check && check.status !== "disputed" ? "somebody has settled it, or decided about the image again."
      : answer.status === "failed" ? gone(answer.error) : null;
    if (why && current) passOver(current, why);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [check, answer.status]);

  async function run(work: () => Promise<void>, failed: (e: unknown) => void) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    try {
      await work();
    } catch (e) {
      if (!alive.current) return;
      if (e instanceof ApiError && e.status === 401) onUnauthorized();
      else failed(e);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function decide(choice: "first" | "second") {
    if (!ready || !current || !check || Date.now() - seen.current < SEEN_MS) return;
    void run(async () => {
      await settleCheck(current.id, user.user_id, choice);
      const { user: who } = check[choice];
      onPlace({ last: `Took ${who}'s answer: ${current.stem}`, undo: place.undo + 1 });
      const rest = rows!.filter((r) => r !== current);
      setRows(rest);
      goOn(rest, place.skipped);
    }, (e) => {
      const why = gone(e);
      if (why) passOver(current, why);
      else setNotice({ tone: "error", text: `Not saved: ${explain(e)}` });
    });
  }

  const edit = () => {
    if (!current || !ready) return;
    void run(async () => {
      const first = await openImage(dataset, current.stem, user.user_id);
      if (!alive.current) { release(first.lease_id).catch(() => {}); return; }   // left in the meantime
      onPlace({ at: current.id });
      onReview(first);
    }, (e) => setNotice({ tone: "error", text: `Could not open ${current.stem}: ${explain(e)}` }));
  };

  function skip() {
    if (!current || busyRef.current) return;
    setNotice(null);
    pass(current);
  }

  function back() {
    const last = place.skipped.filter((id) => rows?.some((r) => r.id === id)).pop();
    if (last === undefined || busyRef.current) return;
    setNotice(null);
    onPlace({ skipped: place.skipped.filter((id) => id !== last), at: last });
  }

  function again() {
    setNotice(null);
    setRound(round + 1);
    onPlace({ skipped: [], at: null });
  }

  const undoLast = () => {
    if (!place.undo) return;
    void run(async () => {
      const r = await undo({ dataset, user_id: user.user_id });
      const give = () => { release(r.lease_id).catch(() => {}); };
      const all = alive.current ? await load() : null;
      if (!alive.current) { give(); return; }
      setRound(round + 1);
      const dispute = all?.find((c) => c.stem === r.stem);
      onPlace({
        undo: place.undo - 1, last: `Undone: ${r.stem}`, at: dispute?.id ?? null,
        skipped: place.skipped.filter((id) => id !== dispute?.id),
      });
      // An edit had ended the dispute for good. As in the gallery, its image is opened again.
      if (all && !dispute) onReview(r);
      else give();
    }, (e) => {
      // Without an answer it may have worked, and a second one would take back the action before.
      onPlace({ undo: 0, last: "" });
      setNotice({ tone: "error", text: undoProblem(e) });
      void load();
    });
  };

  useHotkeys([
    { key: "1", run: () => decide("first") },
    { key: "2", run: () => decide("second") },
    { key: "e", run: edit },
    { key: "ArrowRight", run: skip },
    { key: "ArrowLeft", run: back },
    { key: "u", run: undoLast },
    { key: "z", ctrl: true, run: undoLast },
  ]);

  const undoButton = place.undo > 0 && (
    <ActionButton hotkey="U" title="Take back your last decision" disabled={busy} onAct={undoLast}>Undo</ActionButton>
  );

  return (
    <div className="dedup settle">
      <div className="dedup-head">
        <button className="btn small" onClick={onBack}>← Quality</button>
        <h2>Disputes</h2>
        <span className="muted">{dataset}</span>
        <span className="spacer" />
        {current && <span className="stem-text">{current.stem}</span>}
        {rows !== null && rows.length > 0 && (
          <span className="num">{rows.length.toLocaleString("en")} left{skipped > 0 && `, ${skipped.toLocaleString("en")} skipped`}</span>
        )}
      </div>
      <Notices items={notice ? [notice] : []} />

      {current && check && ready ? (
        <SettlePair key={keyOf(check.id)} check={check} img={picture.img!} you={user.username} busy={busy} onChoose={decide} />
      ) : (
        <div className="dedup-empty">
          {current && answer.status === "failed" ? (
            <Problem text={`Could not load the two answers: ${explain(answer.error)}`} onRetry={retry} />
          ) : current && picture.status === "failed" ? (
            <Problem text="This picture could not be loaded, so the two answers cannot be compared." onRetry={retryPicture} />
          ) : loadError ? (
            <Problem text={loadError} onRetry={() => void load()} />
          ) : current || loading ? (
            <p className="late" role="status">Loading…</p>
          ) : (
            <>
              <p role="status">{skipped ? `Only the ${plural(skipped, "dispute")} you skipped ${skipped === 1 ? "is" : "are"} left.` : "Nothing left to settle."}</p>
              <div className="dedup-actions">
                {skipped > 0 && <button className="primary" autoFocus onClick={again}>Go through them again</button>}
                <button className={skipped ? "btn" : "primary"} autoFocus={!skipped} onClick={onBack}>Back to Quality</button>
              </div>
            </>
          )}
        </div>
      )}

      <div className="actionbar">
        {current && (
          <>
            <ActionButton hotkey="E" title="Neither is right: correct the labels yourself" disabled={!ready || busy} onAct={edit}>Edit</ActionButton>
            <ActionButton hotkey="→" title="Decide later (← goes back)" disabled={busy} many onAct={skip}>Skip</ActionButton>
          </>
        )}
        {undoButton}
        <span className="last" role="status" title={place.last}>{place.last}</span>
        <span className="spacer" />
        {current && <span className="hint">Tab next difference · Z zoom · 0 full picture</span>}
      </div>
    </div>
  );
}
