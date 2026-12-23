export interface Notice {
  tone: "error" | "warn";
  text: string;
  action?: { label: string; run: () => void; disabled?: boolean };
}

/** Lines above the picture for what the user must know before acting on it. */
export function Notices({ items }: { items: Notice[] }) {
  if (items.length === 0) return null;
  return (
    <div className="notices">
      {items.map(({ tone, text, action }) => (
        <div key={text} className={`notice ${tone}`} role={tone === "error" ? "alert" : "status"}>
          <span>{text}</span>
          {action && <button type="button" disabled={action.disabled} onClick={action.run}>{action.label}</button>}
        </div>
      ))}
    </div>
  );
}
