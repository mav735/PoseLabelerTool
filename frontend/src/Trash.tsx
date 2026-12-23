import { useCallback, useEffect, useState } from "react";
import { explain, trashImageUrl, trashList, trashRestore } from "./api";
import { plural } from "./format";
import { Problem } from "./Problem";

/** Pictures on screen at once: a trash of thousands must not load at once. */
const PAGE = 24;

function Thumb({ url }: { url: string }) {
  const [broken, setBroken] = useState(false);
  if (broken) return <span className="thumb">no preview</span>;
  return (
    <a className="thumb" href={url} target="_blank" rel="noreferrer" title="Open the full picture">
      <img src={url} alt="" loading="lazy" onError={() => setBroken(true)} />
    </a>
  );
}

export function Trash({ dataset }: { dataset: string }) {
  const [stems, setStems] = useState<string[] | null>(null);
  const [page, setPage] = useState(0);
  const [loadErr, setLoadErr] = useState("");
  const [err, setErr] = useState("");
  const [done, setDone] = useState("");
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    setLoadErr("");
    try { setStems((await trashList(dataset)).stems); }
    catch (e) { setLoadErr(`Could not load the trash: ${explain(e)}`); }
  }, [dataset]);
  useEffect(() => { void load(); }, [load]);

  async function restore(stem: string) {
    setBusy(stem); setErr(""); setDone("");
    try {
      const { ok } = await trashRestore(dataset, stem);
      if (!ok) throw new Error();
      setStems((all) => all && all.filter((s) => s !== stem));
      setDone(`${stem} is back in the dataset.`);
    } catch (e) {
      setErr(`Could not restore ${stem}` + (e instanceof Error && e.message ? `: ${explain(e)}` : "."));
    }
    setBusy("");
  }

  const pages = Math.max(1, Math.ceil((stems?.length ?? 0) / PAGE));
  const at = Math.min(page, pages - 1);      // the last page can empty out
  const first = at * PAGE;
  const shown = stems?.slice(first, first + PAGE) ?? [];

  return (
    <fieldset>
      <legend>Trash</legend>
      <p className="muted">
        Images that anyone dropped or deleted as a duplicate. Restore puts an image back with the label it had.
      </p>
      {loadErr && <Problem text={loadErr} onRetry={() => void load()} />}
      {stems === null && !loadErr && <p className="skeleton" role="status">Loading the trash…</p>}
      {stems?.length === 0 && <p className="muted">The trash is empty.</p>}
      {err && <Problem text={err} />}
      {done && <p className="info" role="status">{done}</p>}
      <ul className="trash">
        {shown.map((stem) => (
          <li key={stem}>
            <Thumb url={trashImageUrl(dataset, stem)} />
            <span className="trash-stem" title={stem}>{stem}</span>
            <button className="btn small" disabled={busy !== ""} aria-label={`Restore ${stem}`}
                    onClick={() => void restore(stem)}>
              {busy === stem ? "Restoring…" : "Restore"}
            </button>
          </li>
        ))}
      </ul>
      {pages > 1 && (
        <div className="pager">
          <button className="btn small" disabled={at === 0} onClick={() => setPage(at - 1)}>Previous</button>
          <span className="muted">{first + 1}–{first + shown.length} of {plural(stems!.length, "image")}</span>
          <button className="btn small" disabled={at === pages - 1} onClick={() => setPage(at + 1)}>Next</button>
        </div>
      )}
    </fieldset>
  );
}
