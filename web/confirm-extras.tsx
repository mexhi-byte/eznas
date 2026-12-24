import { useCallback, useState } from "react";
import type { Job } from "./api";
import { JobProgress } from "./ui";

/**
 * Jobs a page has started, and what became of them.
 *
 * Each page used to keep its own list and drop an entry a few seconds after
 * the job ended — whether it had succeeded or failed. A failed pool creation
 * or a failed wipe was on screen for six seconds and then gone, with nothing
 * left to say it had happened. A job that succeeded still clears itself; one
 * that failed stays until somebody dismisses it.
 */
export interface TrackedJob {
  id: number;
  label: string;
  failed?: boolean;
}

export function useJobs(onSettled?: (job: Job) => void) {
  const [jobs, setJobs] = useState<TrackedJob[]>([]);

  const add = useCallback((id: number, label: string) => {
    setJobs((all) => (all.some((j) => j.id === id) ? all : [...all, { id, label }]));
  }, []);
  const dismiss = useCallback((id: number) => setJobs((all) => all.filter((j) => j.id !== id)), []);

  const tray = jobs.length ? (
    <div className="job-tray">
      {jobs.map((j) => (
        <div key={j.id}>
          <JobProgress
            jobId={j.id}
            label={j.label}
            onDone={(job) => {
              onSettled?.(job);
              if (job.state === "SUCCESS") setTimeout(() => dismiss(j.id), 6000);
              else setJobs((all) => all.map((x) => (x.id === j.id ? { ...x, failed: true } : x)));
            }}
          />
          {j.failed && (
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 4 }}>
              <button className="btn" style={{ flex: "none", padding: "3px 10px" }} onClick={() => dismiss(j.id)}>
                Dismiss
              </button>
            </div>
          )}
        </div>
      ))}
    </div>
  ) : null;

  return { jobs, add, dismiss, tray };
}

/** A date and time a person can act on, next to "2d ago". */
export function absolute(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** "about 14 months", "about 3 weeks", "about 5 days" — as precise as a straight line deserves. */
export function roughly(days: number): string {
  if (days < 1) return "less than a day";
  if (days < 14) return `about ${Math.round(days)} day${Math.round(days) === 1 ? "" : "s"}`;
  if (days < 60) return `about ${Math.round(days / 7)} weeks`;
  if (days < 730) return `about ${Math.round(days / 30.4)} months`;
  return `about ${Math.round(days / 365)} years`;
}

export interface PoolForecast {
  pool: string;
  size: number;
  used: number;
  state: "insufficient" | "steady" | "growing";
  bytesPerDay: number | null;
  daysTo80: number | null;
  daysToFull: number | null;
  samples: number;
  spanDays: number;
}

/** One sentence about where a pool is heading. */
export function forecastLine(f: PoolForecast | undefined): string {
  if (!f) return "";
  if (f.state === "insufficient") {
    return "Not enough history yet to say when this fills. The console notes the usage a few times a day.";
  }
  if (f.state === "steady") return "Not filling at a rate worth planning around.";
  if (f.daysToFull === null) return "";
  if (f.daysToFull > 3650) return "More than ten years of room at the rate it has been filling.";
  const full = `Full in ${roughly(f.daysToFull)} at the rate it has been filling`;
  if (f.daysTo80 !== null && f.daysTo80 > 0 && f.daysTo80 < f.daysToFull) {
    return `${full}; 80%, where ZFS starts to slow, in ${roughly(f.daysTo80)}.`;
  }
  return `${full}.`;
}
