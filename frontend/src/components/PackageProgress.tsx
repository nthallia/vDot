import { useEffect, useRef } from "react";

export interface PackageJob {
  name: string;
  /** The file that is being copied, "" before the first one. */
  file: string;
  done: number;
  total: number;
  cancelling?: boolean;
}

const size = (bytes: number) =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;

/** Shown from the moment that a folder was chosen until everything is copied. */
export default function PackageProgress({ job, onCancel }: { job: PackageJob; onCancel: () => void }) {
  const sheetRef = useRef<HTMLDivElement>(null);
  useEffect(() => sheetRef.current?.focus(), []);
  const percent = job.total > 0 ? Math.min(100, (job.done / job.total) * 100) : 0;

  return (
    <div className="sheet-backdrop" onKeyDown={(e) => e.stopPropagation()}>
      <div className="sheet package" role="dialog" aria-modal="true" aria-label="Saving with all files" tabIndex={-1} ref={sheetRef}>
        <h2>Saving “{job.name}”</h2>
        <p>{job.file ? `Copying ${job.file}` : "Creating the project file"}</p>
        <div
          className="package__bar"
          role="progressbar"
          aria-label="Copied"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(percent)}
        >
          <i style={{ width: `${percent}%` }} />
        </div>
        <footer>
          <output>{job.total > 0 && `${size(job.done)} of ${size(job.total)}`}</output>
          <button type="button" className="prefs__quiet" onClick={onCancel} disabled={job.cancelling}>
            {job.cancelling ? "Stopping…" : "Cancel"}
          </button>
        </footer>
      </div>
    </div>
  );
}
