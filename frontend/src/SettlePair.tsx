import { useLayoutEffect, useMemo, useRef, type PointerEvent } from "react";
import { ActionButton } from "./ActionButton";
import { DECISIONS } from "./constants";
import { around, describe, differences, hasLabels, headline, personName, seenBy } from "./disputes";
import { plural } from "./format";
import { useHotkeys } from "./hotkeys";
import { useLive } from "./live";
import { denormGT, drawAnswer } from "./render";
import type { CheckAnswer, CheckInfo } from "./types";
import { capture, useViewport } from "./viewport";

type Side = "first" | "second";

/** Two answers about one picture, side by side in the same place and zoom, and
    what differs between them. It starts with all of that in view. */
export function SettlePair({ check, img, you, busy, onChoose }: {
  check: CheckInfo; img: HTMLImageElement;
  /** The name of the user, who can be one of the two. */
  you: string;
  busy: boolean;
  onChoose: (side: Side) => void;
}) {
  const { width: W, height: H } = check;
  const people = useMemo(() => ({
    first: denormGT(check.first.instances, W, H),
    second: hasLabels(check.second) ? denormGT(check.second.instances, W, H) : [],
  }), [check, W, H]);
  const all = useMemo(() => differences(check), [check]);
  const apart = useMemo(() => ({ first: seenBy("first", all), second: seenBy("second", all) }), [all]);
  // The place in `all` of the one to look at. Null: all of them.
  const [at, atRef, setAt] = useLive<number | null>(all.length === 1 ? 0 : null);

  const left = useViewport(W, H, () => paint("first"), undefined, (camera) => right.show(camera));
  const right = useViewport(W, H, () => paint("second"), undefined, (camera) => left.show(camera));
  function paint(side: Side) {
    const { begin, camera } = side === "first" ? left : right;
    const ctx = begin();
    if (!ctx) return;
    const { t } = camera.current;
    ctx.drawImage(img, t.tx, t.ty, W * t.scale, H * t.scale);
    drawAnswer(ctx, t, people[side], people[side === "first" ? "second" : "first"], apart[side], at);
  }

  function zoom(to: number | null) {
    const box = around(to === null ? all : all.slice(to, to + 1), people.first, people.second);
    if (box) left.zoomTo(box);
  }
  function lookAt(to: number | null) { setAt(to); zoom(to); }
  function step(by: 1 | -1) {
    if (all.length === 0) return;
    const from = atRef.current ?? (by > 0 ? -1 : all.length);
    lookAt((from + by + all.length) % all.length);
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => zoom(at), []);

  useHotkeys([
    { key: "Tab", run: () => step(1) },
    { key: "Tab", shift: true, run: () => step(-1) },
    { key: "z", run: () => zoom(atRef.current) },
    { key: "0", run: left.fit },
  ]);

  const press = useRef<{ x: number; y: number } | null>(null);
  const drag = {
    onPointerDown(e: PointerEvent) { if (e.button <= 1) { press.current = { x: e.clientX, y: e.clientY }; capture(e); } },
    onPointerMove(e: PointerEvent) {
      if (!press.current) return;
      left.pan(e.clientX - press.current.x, e.clientY - press.current.y);
      press.current = { x: e.clientX, y: e.clientY };
    },
    onPointerUp() { press.current = null; },
    onPointerCancel() { press.current = null; },
  };

  return (
    <div className="settle-main">
      <div className="settle-what">
        <p role="status">{headline(check, all)}</p>
        {all.length > 1 && (
          <ul>
            {all.map((d, i) => (
              <li key={i}>
                <button type="button" ref={at === i ? (el) => el?.scrollIntoView?.({ block: "nearest" }) : undefined}
                        className={at === i ? "active" : ""} aria-pressed={at === i} title={describe(d, check)}
                        onClick={() => lookAt(at === i ? null : i)}>
                  <b>{personName(d)}</b> {describe(d, check)}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="dedup-pair">
        {([["first", left], ["second", right]] as const).map(([side, view]) => (
          <figure key={side}>
            <figcaption>
              <ActionButton hotkey={side === "first" ? "1" : "2"} disabled={busy} title={TITLES[side]} onAct={() => onChoose(side)}>
                {side === "first" ? "Keep this" : take(check.second)}
              </ActionButton>
              <Who answer={check[side]} you={you} />
            </figcaption>
            <div className="dedup-pic">
              <canvas ref={view.canvasRef} aria-label={`The answer of ${check[side].user}`} onWheel={view.onWheel} {...drag} />
              {!hasLabels(check[side]) && <span className="settle-over">{DECISIONS[check[side].action]}</span>}
            </div>
          </figure>
        ))}
      </div>
    </div>
  );
}

const TITLES: Record<Side, string> = {
  first: "The first answer is right: the labels stay as they are",
  second: "The second answer is right: it takes the place of the first",
};

const take = ({ action }: CheckAnswer) =>
  action === "drop" ? "Drop the image" : action === "unsure" ? "Leave the question" : "Take this";

function Who({ answer, you }: { answer: CheckAnswer; you: string }) {
  const { user, action, instances } = answer;
  return (
    <span className="settle-who">
      <b title={user}>{user}</b>
      {user === you && <span>(you)</span>}
      <span>{DECISIONS[action]}{hasLabels(answer) && ` · ${instances.length ? plural(instances.length, "person", "people") : "nobody labelled"}`}</span>
    </span>
  );
}
