import { useState } from "react";
import { explain, login } from "./api";
import { Problem } from "./Problem";

export function Login({ onLogin, name: known = "", note = "" }: {
  onLogin: (u: { user_id: number; username: string }) => void;
  name?: string;
  /** Why the user is back here. */
  note?: string;
}) {
  const [name, setName] = useState(known);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  async function go(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!name.trim()) { setErr("Enter a name first."); return; }
    setBusy(true);
    setErr("");
    try { onLogin(await login(name.trim())); }
    catch (e) { setErr(`Could not log in: ${explain(e)}`); setBusy(false); }
  }

  return (
    <div className="panel-wrap">
      <form className="panel" onSubmit={(e) => void go(e)}>
        <h1>Pose Labeler</h1>
        {note && <p className="info" role="status">{note}</p>}
        {/* A visible label, not a placeholder: the placeholder disappears as
            soon as the field has content, and it was the only thing naming
            this input for a screen reader. */}
        <label htmlFor="login-username">
          username
          <input id="login-username" value={name} onChange={(e) => setName(e.target.value)}
                 autoFocus autoComplete="username" maxLength={64} />
        </label>
        <p className="muted">No password. Your reviews are saved under this name.</p>
        <button type="submit" className="primary" disabled={busy}>{busy ? "Logging in…" : "Log in"}</button>
        {err && <Problem text={err} />}
      </form>
    </div>
  );
}
