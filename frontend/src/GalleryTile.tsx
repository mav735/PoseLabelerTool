import { useState, type ReactNode } from "react";
import { thumbUrl } from "./api";
import { DECISIONS, KPT_SIDE, SIDE_COLORS, SKELETON, type Side } from "./constants";
import { ago, plural } from "./format";
import type { GalleryItem, ImageStatus, Instance } from "./types";

/** What has become of an image, in words. */
function story({ status, last, question }: GalleryItem): string {
  if (question) return `${question.user} is not sure${question.text && `: ${question.text}`}`;
  // A restored image is to be reviewed again, whatever was decided about it before.
  if (status === "todo") return "Not reviewed";
  // Deleted as a duplicate, which leaves what was decided about its labels as it was.
  if (status === "dropped" && last?.action !== "drop") return "Dropped";
  return last ? `${DECISIONS[last.action]} by ${last.user} · ${ago(last.at)}` : "Reviewed";
}

/** Purged, or it vanished from the dataset. */
const isGone = (item: GalleryItem) => item.status === "dropped" && !item.in_trash;

function details(item: GalleryItem): string {
  if (isGone(item)) return "The file is gone";
  return [
    item.open_by && `Open: ${item.open_by}`,
    item.instances.length ? plural(item.instances.length, "person", "people") : "nobody",
    item.prelabeled && "by a model",
    item.score !== null && `disputed ${item.score.toFixed(2)}`,
  ].filter(Boolean).join(" · ");
}

/** Signs of different shape, so that the colour is not all there is to go by. */
const SIGNS: Partial<Record<ImageStatus, { name: string; path: string }>> = {
  reviewed: { name: "Reviewed", path: "M3.5 8.5l3 3 6-7" },
  unsure: { name: "Question", path: "M5.6 5.9a2.5 2.5 0 1 1 3.7 2.3c-.9.5-1.3 1-1.3 1.9M8 12.6v.1" },
  dropped: { name: "Dropped", path: "M4.5 4.5l7 7M11.5 4.5l-7 7" },
};

function Sign({ status }: { status: ImageStatus }) {
  const sign = SIGNS[status];
  return sign ? (
    <svg className={`tile-sign ${status}`} viewBox="0 0 16 16" role="img" aria-label={sign.name}>
      <title>{sign.name}</title>
      <path d={sign.path} />
    </svg>
  ) : null;
}

interface Size { width: number; height: number; }

/** The lines of everybody's skeleton that belong to one side of the body. */
function lines(instances: Instance[], { width, height }: Size, side: Side): string {
  const at = ([x, y]: [number, number, number]) => `${(x * width).toFixed(1)} ${(y * height).toFixed(1)}`;
  return instances.flatMap(({ kpts }) => SKELETON
    .filter(([a, b]) => KPT_SIDE[b] === side && kpts[a]?.[2] > 0 && kpts[b]?.[2] > 0)
    .map(([a, b]) => `M${at(kpts[a])}L${at(kpts[b])}`)).join("");
}

function Picture({ dataset, item }: { dataset: string; item: GalleryItem }) {
  // The size of the picture itself: the one from the last scan can be that of an older file.
  const [size, setSize] = useState<Size | "broken" | null>(null);
  if (size === "broken") return <span className="tile-none">no preview</span>;
  const paths = size && (["mid", "left", "right"] as const).map((side) => ({ side, d: lines(item.instances, size, side) }));
  return (
    <>
      <img src={thumbUrl(dataset, item.stem)} alt="" loading="lazy" decoding="async" draggable={false}
           onLoad={({ currentTarget: img }) => setSize({ width: img.naturalWidth, height: img.naturalHeight })}
           onError={() => setSize("broken")} />
      {/* Labels are never shown without their own picture. */}
      {paths && (
        <svg className="tile-labels" viewBox={`0 0 ${size.width} ${size.height}`} aria-hidden="true">
          <path className="under" d={paths.map((p) => p.d).join("")} />
          {paths.map(({ side, d }) => <path key={side} d={d} stroke={SIDE_COLORS[side]} />)}
        </svg>
      )}
    </>
  );
}

/** One image. Whatever its state, it holds exactly one button, for the arrow keys: open or
    restore, or one that does nothing if the file is gone. */
export function GalleryTile({ dataset, item, active, busy, onFocus, onOpen, onRestore }: {
  dataset: string;
  item: GalleryItem;
  /** The one tile that Tab stops at. */
  active: boolean;
  /** Being opened or restored. */
  busy: boolean;
  onFocus: () => void; onOpen: () => void; onRestore: () => void;
}) {
  const text = story(item), more = details(item), gone = isGone(item);
  const button = {
    type: "button" as const, tabIndex: active ? 0 : -1, "aria-busy": busy, onFocus,
    // The second half of a double click in the review, or a key held down since, must do nothing here.
    onClick: (e: React.MouseEvent) => { if (e.detail < 2 && !gone) (item.status === "dropped" ? onRestore : onOpen)(); },
    onKeyDown: (e: React.KeyboardEvent) => { if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault(); },
  };
  const picture = (extra?: ReactNode) => (
    <span className="tile-pic">
      <Picture dataset={dataset} item={item} />
      <Sign status={item.status} />
      {busy && <span className="tile-wait">{item.status === "dropped" ? "Restoring…" : "Opening…"}</span>}
      {extra}
    </span>
  );
  const caption = (
    <>
      {/* The end of a long name tells more than its middle. */}
      <span className="tile-stem" title={item.stem}>
        <span>{item.stem.slice(0, -7)}</span><span>{item.stem.slice(-7)}</span>
      </span>
      <span className={`tile-text${item.question ? " question" : ""}`} title={text}>{text}</span>
      {!item.question && <span className="tile-text more" title={more}>{more}</span>}
    </>
  );
  return (
    <li className={`tile ${item.status}`}>
      {item.status === "dropped" && !gone ? (
        <>
          {picture(<button {...button} className="btn small" aria-label={`Restore ${item.stem}`}>Restore</button>)}
          {caption}
        </>
      ) : (
        <button {...button} className="tile-open" aria-disabled={gone || undefined} aria-label={`${item.stem}. ${text}. ${more}`}>
          {picture()}
          {caption}
        </button>
      )}
    </li>
  );
}
