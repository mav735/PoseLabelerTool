import { useCallback, useEffect, useRef, useState } from "react";
import { explain, getQuality, setCheckShare } from "./api";
import { KPT_FULL_NAMES } from "./constants";
import { share as pct } from "./format";
import { useSlow } from "./hooks";
import { Problem } from "./Problem";
import type { QualityInfo } from "./types";

type Person = QualityInfo["people"][number];

const SHARES = [0, 0.01, 0.03, 0.05, 0.1];
const shareName = (share: number) => share === 0 ? "Off" : `${+(share * 100).toFixed(1)}%`;

/** How well the work on a dataset agrees: whose decisions were changed later, and
    what two people made of the same image. */
export function Quality({ dataset, onSettle, onBack }: { dataset: string; onSettle: () => void; onBack: () => void }) {
  const [info, setInfo] = useState<QualityInfo | null>(null);
  const [error, setError] = useState("");
  const asked = useRef(0);                              // newest request; older answers are dropped

  const load = useCallback(async () => {
    const mine = ++asked.current;
    setError("");
    try {
      const got = await getQuality(dataset);
      if (mine === asked.current) setInfo(got);
    } catch (e) {
      if (mine === asked.current) setError(`Could not load the numbers: ${explain(e)}`);
    }
  }, [dataset]);
  useEffect(() => { void load(); return () => { asked.current++; }; }, [load]);
  const slow = useSlow(info === null && !error);

  return (
    <div className="quality">
      <div className="dedup-head">
        <button className="btn small" onClick={onBack}>← Setup</button>
        <h2>Quality</h2>
        <span className="muted">{dataset}</span>
      </div>
      <div className="quality-scroll">
        {error && <Problem text={error} onRetry={() => void load()} />}
        {!info && !error && (
          <p className="late muted" role="status">
            Loading…{slow && " A dataset that is opened for the first time gets scanned, which can take a minute."}
          </p>
        )}
        {info && (
          <>
            <SecondLooks dataset={dataset} info={info} onSettle={onSettle}
              onShare={(share) => { asked.current++; setInfo((now) => now && { ...now, share }); }} onUnsure={load} />
            <div className="quality-parts">
              <People people={info.people} />
              <Points points={info.points} />
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function SecondLooks({ dataset, info, onShare, onUnsure, onSettle }: {
  dataset: string; info: QualityInfo;
  onShare: (share: number) => void;
  /** It is not known what the server has now. */
  onUnsure: () => void;
  onSettle: () => void;
}) {
  const [saving, setSaving] = useState<number | null>(null);
  const [problem, setProblem] = useState("");
  const { share, checks: { open, agreed, disputed, settled } } = info;
  const done = agreed + disputed + settled;
  // Somebody may have set another one on the server.
  const shares = SHARES.includes(share) ? SHARES : [...SHARES, share].sort((a, b) => a - b);

  async function choose(next: number) {
    if (saving !== null || next === share) return;
    setSaving(next);
    setProblem("");
    try {
      await setCheckShare(dataset, next);
      onShare(next);
    } catch (e) {
      setProblem(`Not saved: ${explain(e)}`);
      onUnsure();
    } finally {
      setSaving(null);
    }
  }

  return (
    <section>
      <div className="quality-title">
        <h3>Second looks</h3>
        {saving !== null && <p className="muted late" role="status">Saving…</p>}
      </div>
      <div className="quality-share">
        <div className="view-control" role="group" aria-label="Share of second looks" aria-busy={saving !== null}>
          {shares.map((s) => (
            <button key={s} type="button" className={s === (saving ?? share) ? "active" : ""} aria-pressed={s === share}
                    aria-disabled={saving !== null} onClick={() => void choose(s)}>{shareName(s)}</button>
          ))}
        </div>
        <p className="muted">
          A share of the images people decide on also goes to a second person, who is not told and sees it as it was before.
          The second answer changes no labels. Where the two differ, somebody settles it.
        </p>
      </div>
      {problem && <Problem text={problem} />}
      <Hint info={info} done={done} />
      {open + done > 0 && (
        <div className="quality-sums">
          <dl>
            <Sum name="Waiting" n={open} about="for a second person" />
            <Sum name="Agreed" n={agreed} about={done ? `${pct(agreed, done)} of ${done.toLocaleString("en")} answered` : "none answered yet"} />
            <Sum name="Disputed" n={disputed} about="to be settled" />
            <Sum name="Settled" n={settled} about="were disputed" />
          </dl>
          {disputed > 0 && <button className="primary" onClick={onSettle}>Settle {disputed.toLocaleString("en")} disputed</button>}
        </div>
      )}
    </section>
  );
}

function Sum({ name, n, about }: { name: string; n: number; about: string }) {
  return <div><dt>{name}</dt><dd><b>{n.toLocaleString("en")}</b><span>{about}</span></dd></div>;
}

/** Why there is nothing to see yet. */
function Hint({ info: { share, people, checks }, done }: { info: QualityInfo; done: number }) {
  const text = share === 0
    ? checks.open > 0 ? "Second looks are off. The ones that wait are still given out."
      : done === 0 ? "Second looks are off. Choose a share to see where people disagree." : ""
    : done > 0 ? ""
    : people.length < 2
      ? `Second looks need a second person. So far ${people.length ? `only ${people[0].username} works` : "nobody works"} on this dataset.`
    : checks.open > 0 ? "Nobody has answered one yet. They come up among the other images."
    : "None has come up yet. They are picked by chance, right after a decision.";
  return text ? <p className="info" role="status">{text}</p> : null;
}

// ── People ────────────────────────────────────────────────────────────────

const ratio = (n: number, of: number) => of > 0 ? n / of : null;

/** `value`: what to sort by. Null: there is nothing to go by, which is last either way. */
const COLUMNS: { name: string; title: string; value: (p: Person) => number | string | null; text?: (p: Person) => string }[] = [
  { name: "Person", title: "Name", value: (p) => p.username.toLowerCase(), text: (p) => p.username },
  { name: "Done", title: "Decisions that were not undone", value: (p) => p.done },
  { name: "Kept", title: "The labels were right", value: (p) => p.keep },
  { name: "Edited", title: "The labels were corrected", value: (p) => p.edit },
  { name: "Cleared", title: "Nobody to label", value: (p) => p.clear },
  { name: "Dropped", title: "Unusable image", value: (p) => p.drop },
  { name: "Not sure", title: "Left to the others with a question", value: (p) => p.unsure },
  { name: "Corrected", title: "Images whose decision somebody else changed later, and their share of all decisions",
    value: (p) => ratio(p.corrected, p.done), text: (p) => p.done ? `${p.corrected.toLocaleString("en")} (${pct(p.corrected, p.done)})` : "–" },
  { name: "Agreement", title: "Second looks with this person in which both answers were the same",
    value: (p) => ratio(p.agreed, p.checked), text: (p) => p.checked ? `${pct(p.agreed, p.checked)} (${p.agreed} of ${p.checked})` : "–" },
];

function People({ people }: { people: Person[] }) {
  const [sort, setSort] = useState({ by: 1, down: true });
  const { value } = COLUMNS[sort.by];
  const sorted = [...people].sort((a, b) => {
    const x = value(a), y = value(b);
    if (x === null || y === null) return Number(x === null) - Number(y === null) || a.username.localeCompare(b.username);
    const order = typeof x === "string" ? x.localeCompare(String(y)) : x - Number(y);
    return (sort.down ? -order : order) || a.username.localeCompare(b.username);
  });
  return (
    <section>
      <h3>People</h3>
      {people.length === 0 ? <p className="muted">Nobody has decided about an image yet.</p> : (
        <div className="quality-table" tabIndex={0} role="region" aria-label="People">
          <table>
            <thead>
              <tr>
                {COLUMNS.map(({ name, title }, i) => (
                  <th key={name} scope="col" aria-sort={sort.by !== i ? undefined : sort.down ? "descending" : "ascending"}>
                    {/* Names start with A, numbers with the highest. */}
                    <button type="button" title={title} onClick={() => setSort({ by: i, down: sort.by === i ? !sort.down : i > 0 })}>
                      {name}<span aria-hidden="true">{sort.by !== i ? "" : sort.down ? "▾" : "▴"}</span>
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sorted.map((p) => (
                <tr key={p.user_id}>
                  {COLUMNS.map(({ name, value: of, text }, i) => i === 0
                    ? <th key={name} scope="row" title={p.username}>{p.username}</th>
                    : <td key={name}>{text ? text(p) : (of(p) as number).toLocaleString("en")}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// ── Points ────────────────────────────────────────────────────────────────

function Points({ points }: { points: QualityInfo["points"] }) {
  const known = points.filter((p) => p.compared > 0)
    .sort((a, b) => b.differ / b.compared - a.differ / a.compared || b.compared - a.compared || a.k - b.k);
  const worst = known.length ? known[0].differ / known[0].compared : 0;
  // The end of the scale, so that the small shares of good work can still be told apart.
  const end = [0.1, 0.2, 0.3, 0.5, 1].find((s) => worst <= s)!;
  return (
    <section>
      <h3>Points people disagree about</h3>
      {known.length === 0 ? <p className="muted">No point has been compared yet.</p> : (
        <>
          <p className="muted">How often a point was in another place in the second answer, or only one of the two had it.</p>
          <ul className="quality-points">
            {known.map(({ k, compared, differ }) => (
              <li key={k}>
                <span>{KPT_FULL_NAMES[k]}</span>
                <span className="quality-bar" aria-hidden="true"><i style={{ width: `${(differ / compared / end) * 100}%` }} /></span>
                <span className="num"><b>{pct(differ, compared)}</b> ({differ.toLocaleString("en")} of {compared.toLocaleString("en")})</span>
              </li>
            ))}
            <li className="quality-axis" aria-hidden="true"><span /><span><i>0%</i><i>{pct(end, 1)}</i></span><span /></li>
          </ul>
        </>
      )}
    </section>
  );
}
