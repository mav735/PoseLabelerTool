import { useEffect, useRef, useState } from "react";
import { ActionButton } from "./ActionButton";
import { useHotkeys } from "./hotkeys";

/** Leaves an image to somebody else, with a question if there is one. */
export function QuestionForm({ busy, onSend, onClose }: {
  busy: boolean;
  onSend: (comment: string) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => field.current?.focus(), []);
  useHotkeys([{ key: "Escape", run: onClose }]); // after a click on the picture
  const send = () => { if (!busy) onSend(text.trim()); };
  return (
    <div className="question-form" role="dialog" aria-label="Not sure"
         onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <label htmlFor="question">Not sure? Leave it to the others.</label>
      <textarea id="question" ref={field} rows={2} maxLength={500} value={text}
        placeholder="What is unclear? (optional)"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.repeat && text === "") e.preventDefault(); // the Q that opened this, still held
          if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (!e.repeat) send();
        }} />
      <div className="question-actions">
        <span className="hint">The labels stay as they are.</span>
        <ActionButton hotkey="Esc" title="Close without sending" onAct={onClose}>Cancel</ActionButton>
        <ActionButton kind="main" hotkey="↵" title="Set this image aside and go on" disabled={busy} onAct={send}>
          {busy ? "Sending…" : "Send"}
        </ActionButton>
      </div>
    </div>
  );
}
