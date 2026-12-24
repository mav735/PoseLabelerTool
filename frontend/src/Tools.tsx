import { useState } from "react";
import { parseNumber } from "./format";
import { useJobs } from "./hooks";
import { JobRun } from "./JobRun";
import { Trash } from "./Trash";

export function Tools({ dataset, onBack }: { dataset: string; onBack: () => void }) {
  const [pool, setPool] = useState("all");
  const [threshold, setThreshold] = useState("3.0");
  const jobs = useJobs();
  const thresh = parseNumber(threshold);

  return (
    <div className="panel-wrap top">
      <div className="panel wide">
        <div className="panel-head">
          <button className="btn small" onClick={onBack}>← Setup</button>
          <h2>Tools</h2>
          <span className="muted">{dataset}</span>
        </div>

        <fieldset>
          <legend>Dedup: find duplicates</legend>
          <p className="muted">
            Finds images that look almost the same as the one before them. This deletes nothing: the pairs go
            to the Dedup screen, where you decide.
          </p>
          <label>look in
            <select value={pool} onChange={(e) => setPool(e.target.value)}>
              <option value="all">all images</option>
              <option value="model">images labelled by a model</option>
              <option value="bad">disputed images</option>
            </select>
          </label>
          <label>threshold
            <input inputMode="decimal" value={threshold} onChange={(e) => setThreshold(e.target.value)} />
          </label>
          <p className="muted">
            Average difference in brightness, 0 to 255. 3 is a good start; a higher value finds more pairs.
          </p>
          <JobRun dataset={dataset} type="dedup" label="Run dedup" jobs={jobs}
            params={thresh > 0 && thresh <= 255 ? { pool, thresh } : null}
            wrong="The threshold must be a number above 0 and at most 255, for example 3." />
        </fieldset>

        <Trash dataset={dataset} />
      </div>
    </div>
  );
}
