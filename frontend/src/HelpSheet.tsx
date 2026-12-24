import { useEffect, useRef } from "react";
import { useHotkeys } from "./hotkeys";

type Row = [keys: string, text: string];

const REVIEW: Row[] = [
  ["K", "Keep: the labels are right"],
  ["C", "Clear: nobody to label here, erase all labels"],
  ["D", "Drop: unusable image, move it to the trash"],
  ["E", "Edit points and boxes"],
  ["Q", "Not sure: leave the image to the others, with a question"],
  ["U / Ctrl+Z", "Undo the last action and reopen its image"],
  ["V / ← →", "View: suggestions, labels, picture"],
  ["Esc", "Back to the gallery, if the image was opened there"],
];
const BOTH: Row[] = [
  ["Tab / Shift+Tab", "Next, previous person"],
  ["P", "Take what the model suggests for this person, or for the next one"],
  ["Shift+P", "Take everything the model suggests"],
  ["Hold M", "Only what the model sees"],
  ["Z", "Zoom in on the person (or double-click a card)"],
  ["0", "Full picture"],
  ["H", "Point names"],
  ["Wheel, drag", "Zoom, move the picture"],
];
const EDITOR: Row[] = [
  ["Enter", "Save and go on"],
  ["Esc", "End adding, then leave the editor"],
  ["Ctrl+Z", "Undo; Ctrl+Shift+Z or Ctrl+Y to redo"],
  ["Drag", "Move a point, or a side of the selected box"],
  ["Shift+drag", "Move the whole person"],
  ["Space+drag", "Move the picture from anywhere, also middle button"],
  ["Right-click", "Point: visible, occluded, absent"],
  ["[ ]", "Previous, next point"],
  ["1 2 3", "Point is visible, occluded, absent"],
  ["Arrows", "Nudge the point by 1 px, with Shift by 5"],
  ["N", "New person, point by point"],
  ["S / Backspace", "While adding: skip a point, go one back"],
  ["X", "Delete the person"],
  ["V", "Suggestions on, off"],
  ["F", "Swap left and right"],
  ["B", "Fit the box to the points"],
];

function Keys({ title, rows }: { title: string; rows: Row[] }) {
  return (
    <section>
      <h3>{title}</h3>
      <dl>
        {rows.map(([keys, text]) => <div key={keys}><dt><kbd>{keys}</kbd></dt><dd>{text}</dd></div>)}
      </dl>
    </section>
  );
}

export function HelpSheet({ onClose }: { onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => closeRef.current?.focus(), []);
  useHotkeys([{ key: "Escape", run: onClose }, { key: "?", run: onClose }]);
  return (
    <div className="help-back" onClick={onClose}>
      <div className="help" role="dialog" aria-modal="true" aria-label="Shortcuts" onClick={(e) => e.stopPropagation()}>
        <div className="help-head">
          <h2>Shortcuts</h2>
          <button type="button" ref={closeRef} className="action-btn" onClick={onClose}>Close<kbd>Esc</kbd></button>
        </div>
        <div className="help-cols">
          <div>
            <Keys title="Review" rows={REVIEW} />
            <Keys title="Review and editor" rows={BOTH} />
            <section>
              <h3>Points</h3>
              <dl className="help-vis">
                <div><dt><i className="vis2" /></dt><dd><b>Visible</b>: you can see it</dd></div>
                <div><dt><i className="vis1" /></dt><dd><b>Occluded</b>: covered, but you can tell where it is</dd></div>
                <div><dt><i className="vis0" /></dt><dd><b>Absent</b>: outside the picture or impossible to place</dd></div>
              </dl>
              <p><span className="side-left">Blue</span> is the person's own left, <span className="side-right">orange</span> their right.</p>
            </section>
          </div>
          <div>
            <Keys title="Editor" rows={EDITOR} />
            <section>
              <h3>Suggestions</h3>
              <dl className="help-vis">
                <div><dt><i className="diamond" /></dt><dd>The model has this point here: click to take it</dd></div>
                <div><dt><i className="dashes" /></dt><dd>Only the model sees this person: click a point to add them</dd></div>
              </dl>
              <p>Nothing is saved before Enter. Ctrl+Z takes a suggestion back.</p>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
