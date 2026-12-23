import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, dedupNext, dedupRelease, dedupReleaseOnExit, dedupResolve, explain, getLabel, imageUrl,
         type DedupPair } from "./api";
import { plural } from "./format";
import { useHotkeys } from "./hotkeys";
import { useSlow } from "./hooks";
import { Problem } from "./Problem";
import { denormGT, drawOverlay } from "./render";
import type { LabelPayload } from "./types";

type Side = "keeper" | "dup";
type Picture = "loading" | "shown" | "failed";
type Decision = Parameters<typeof dedupResolve>[2];

const WAITING: Record<Side, Picture> = { keeper: "loading", dup: "loading" };
/** Slow enough to stay under three flashes a second. */
const BLINK_MS = 400;

export function DedupReview({ dataset, user, onBack, onUnauthorized }: {
  dataset: string; user: { user_id: number; username: string };
  onBack: () => void; onUnauthorized: () => void;
}) {
  const [pair, setPair] = useState<DedupPair | null>(null);     // null while loading
  const [pictures, setPictures] = useState(WAITING);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [last, setLast] = useState("");
  const [blinking, setBlinking] = useState(false);
  const busyRef = useRef(false);
  const alive = useRef(false);
  /** The pair this user holds and has not decided on. */
  const held = useRef<number | null>(null);

  const both = pictures.keeper === "shown" && pictures.dup === "shown";
  const broken = pictures.keeper === "failed" || pictures.dup === "failed";

  const fail = useCallback((what: string, e: unknown) => {
    if (e instanceof ApiError && e.status === 401) onUnauthorized();
    else setError(`${what}: ${explain(e)}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const load = useCallback(async () => {
    setError(""); setPair(null); setPictures(WAITING); setBlinking(false);
    try {
      const next = await dedupNext(dataset, user.user_id);
      if (!alive.current) {                  // left while it was on its way
        if (next.id !== null) dedupRelease(next.id, user.user_id).catch(() => {});
        return;
      }
      held.current = next.id;
      setPair(next);
    } catch (e) {
      if (alive.current) fail("Could not load the next pair", e);
    }
  }, [dataset, user.user_id, fail]);

  useEffect(() => {
    alive.current = true;
    void load();
    // Not while a decision is being saved: the release could overtake it.
    const mine = () => (busyRef.current ? null : held.current);
    const onHide = () => { const id = mine(); if (id !== null) dedupReleaseOnExit(id, user.user_id); };
    // Back from the browser's page cache: the pair was given up on the way out.
    const onShow = (e: PageTransitionEvent) => { if (e.persisted) void load(); };
    window.addEventListener("pagehide", onHide);
    window.addEventListener("pageshow", onShow);
    return () => {
      alive.current = false;
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("pageshow", onShow);
      const id = mine();
      if (id !== null) dedupRelease(id, user.user_id).catch(() => {});
      held.current = null;
    };
  }, [load, user.user_id]);

  async function decide(action: Decision) {
    if (busyRef.current || !pair || pair.id === null) return;
    busyRef.current = true;
    setBusy(true); setError("");
    let saved = false;
    try {
      const { deleted } = await dedupResolve(pair.id, user.user_id, action);
      saved = true;
      held.current = null;
      setLast(action === "keep" ? "Kept both."
        : deleted ? `Deleted ${deleted}. You can restore it in Tools, under Trash.`
        : "Nothing was deleted: one of the two was gone already.");
    } catch (e) {
      fail("Not saved", e);
    }
    busyRef.current = false;
    setBusy(false);
    if (saved && alive.current) await load();
  }

  // Only what is on screen can be judged; a blinking pair has just swapped sides.
  const act = (action: Decision) => { if (both && !blinking) void decide(action); };
  const click = (action: Decision) => (e: React.MouseEvent) => { if (e.detail < 2) act(action); };

  useHotkeys([
    { key: "d", run: () => act("delete") },
    { key: "a", run: () => act("delete_keeper") },
    { key: "k", run: () => act("keep") },
    { key: " ", run: () => { if (both) setBlinking(true); } },
  ]);

  // Blinking swaps the two pictures, captions included, for as long as Space is held.
  const [swapped, setSwapped] = useState(false);
  useEffect(() => {
    if (!blinking) return;
    setSwapped(true);
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const id = still ? 0 : window.setInterval(() => setSwapped((s) => !s), BLINK_MS);
    const stop = () => setBlinking(false);
    const onUp = (e: KeyboardEvent) => { if (e.code === "Space" || e.key === " ") { e.preventDefault(); stop(); } };
    window.addEventListener("keyup", onUp);
    window.addEventListener("blur", stop);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("keyup", onUp);
      window.removeEventListener("blur", stop);
      setSwapped(false);
    };
  }, [blinking]);

  const slow = useSlow(pair === null && !error);
  const open = pair !== null && pair.id !== null;

  return (
    <div className="dedup">
      <div className="dedup-head">
        <button className="btn small" onClick={onBack}>← Setup</button>
        <h2>Duplicates</h2>
        <span className="muted">{dataset}</span>
        <span className="spacer" />
        {open && pair.diff !== undefined && <span className="num" title="0 means identical">difference {pair.diff.toFixed(2)}</span>}
        {open && pair.remaining !== undefined && <span className="num">{plural(pair.remaining, "pair")} left</span>}
      </div>

      {open ? (
        <div className={`dedup-pair${swapped ? " swapped" : ""}`}>
          {(["keeper", "dup"] as const).map((side) => (
            // The key ties a picture to its pair: the next pair starts from an empty frame.
            <Frame key={`${pair.id} ${side}`} dataset={dataset} stem={pair[side]!}
              title={side === "keeper" ? "Original" : "Duplicate"}
              approved={side === "keeper" ? pair.keeper_approved : pair.dup_approved}
              onPicture={(p) => setPictures((all) => ({ ...all, [side]: p }))} />
          ))}
        </div>
      ) : (
        <div className="dedup-empty">
          {pair === null && !error && (
            <p role="status">Loading the next pair…{slow && " A dataset that is opened for the first time gets scanned, which can take a minute."}</p>
          )}
          {pair !== null && (
            <>
              <p role="status">No duplicates left to review.</p>
              <p className="muted">Run dedup in Tools to look for more.</p>
            </>
          )}
          {error && <Problem text={error} onRetry={() => void load()} />}
          {last && <p className="muted">{last}</p>}
        </div>
      )}

      {open && (
        <div className="dedup-bar">
          <div className="dedup-actions">
            <button className="action-btn drop" disabled={!both || busy} onClick={click("delete_keeper")}>
              <span className="dot" />Delete original <kbd>A</kbd>
            </button>
            <button className="action-btn keep" disabled={!both || busy} onClick={click("keep")}>
              <span className="dot" />Keep both <kbd>K</kbd>
            </button>
            <button className="action-btn drop" disabled={!both || busy} onClick={click("delete")}>
              <span className="dot" />Delete duplicate <kbd>D</kbd>
            </button>
          </div>
          {/* As tall as a message, so that the pictures do not jump when one appears. */}
          <div className="dedup-note">
            {error ? <Problem text={error} retry="Load the pair again" onRetry={() => void load()} />
              : broken ? (
                <Problem text="A picture could not be loaded, so this pair cannot be compared."
                  retry="Keep both without comparing" onRetry={() => void decide("keep")} />
              ) : (
                <p className="muted" role="status">
                  {busy ? "Saving…" : last || "Deleting an image also deletes its label."}
                  {" "}Hold <kbd>Space</kbd> to blink between the two pictures.
                </p>
              )}
          </div>
        </div>
      )}
    </div>
  );
}

/** One picture with its labels drawn over it. */
function Frame({ dataset, stem, title, approved, onPicture }: {
  dataset: string; stem: string; title: string;
  /** Whether a person has reviewed it already; the server may not say. */
  approved?: boolean;
  onPicture: (p: Picture) => void;
}) {
  const [picture, setPicture] = useState<Picture>("loading");
  const [attempt, setAttempt] = useState(0);
  const [label, setLabel] = useState<LabelPayload | null>(null);
  const [labelErr, setLabelErr] = useState("");
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const settled = label !== null || labelErr !== "";
  // Deleting an image deletes its labels, so they have to be on screen as well.
  const state: Picture = picture === "shown" && !settled ? "loading" : picture;

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { onPicture(state); }, [state]);

  useEffect(() => {
    let gone = false;
    getLabel(dataset, stem).then(
      (l) => { if (!gone) setLabel(l); },
      (e) => { if (!gone) setLabelErr(`The labels could not be loaded: ${explain(e)}`); });
    return () => { gone = true; };
  }, [dataset, stem]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !label) return;
    const draw = () => {
      const cw = canvas.clientWidth, ch = canvas.clientHeight, dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
      const ctx = canvas.getContext("2d");
      if (!ctx || !label.width || !label.height) return;
      ctx.scale(dpr, dpr);
      // The same fit as `object-fit: contain` gives the picture underneath.
      const scale = Math.min(cw / label.width, ch / label.height);
      drawOverlay(ctx, { scale, tx: (cw - label.width * scale) / 2, ty: (ch - label.height * scale) / 2 },
        { gt: denormGT(label.instances, label.width, label.height), pred: [], imgW: label.width, imgH: label.height },
        0, null);
    };
    const ro = new ResizeObserver(draw);         // also fires once at the start
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [label]);

  const people = !label ? "" : label.instances.length
    ? plural(label.instances.length, "person", "people") : "no people labeled";

  return (
    <figure>
      <figcaption>
        <b>{title}</b> <span className="stem-text">{stem}</span>
        {people && <span>{people}</span>}
        {approved !== undefined && <span className={approved ? "reviewed" : ""}>{approved ? "reviewed" : "not reviewed"}</span>}
      </figcaption>
      <div className="dedup-pic">
        {picture !== "failed" && (
          <img key={attempt} src={imageUrl(dataset, stem)} alt={`${title} ${stem}`}
               onLoad={() => setPicture("shown")} onError={() => setPicture("failed")} />
        )}
        <canvas ref={canvasRef} hidden={picture !== "shown"} />
        {state === "loading" && <p className="dedup-over" role="status">Loading…</p>}
        {picture === "failed" && (
          <div className="dedup-over">
            <Problem text="This picture could not be loaded."
              onRetry={() => { setPicture("loading"); setAttempt((n) => n + 1); }} />
          </div>
        )}
      </div>
      {(labelErr || label?.label_error) && <p className="frame-note">{labelErr || label?.label_error}</p>}
    </figure>
  );
}
