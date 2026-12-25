import { existsSync, readFileSync } from "node:fs";
import { dataFile, writeState } from "./paths.js";

/**
 * When a pool will be full, from how it has been filling.
 *
 * A pool at 71% says nothing about whether that is a problem this month or in
 * three years. The NAS keeps no long history of pool usage that survives an
 * upgrade, so the console keeps its own: one sample every few hours, a year
 * of them, and a straight line through the recent ones. A straight line is
 * the honest model — anything cleverer claims to know what will be bought and
 * deleted next quarter.
 */

export interface UsageSample {
  /** Milliseconds since the epoch. */
  at: number;
  /** Bytes allocated in the pool. */
  used: number;
}

export interface Forecast {
  /**
   * "insufficient": too little history to say anything.
   * "steady": not growing at a rate worth naming (or shrinking).
   * "growing": filling, with the dates below.
   */
  state: "insufficient" | "steady" | "growing";
  /** The trend, in bytes a day. Negative when the pool is emptying. */
  bytesPerDay: number | null;
  /** Days until 80% full, the point ZFS starts to slow down. 0 when already past. */
  daysTo80: number | null;
  /** Days until nothing more fits. */
  daysToFull: number | null;
  /** How many samples the line was drawn through, and the days they cover. */
  samples: number;
  spanDays: number;
}

const DAY = 86_400_000;
/** The line is drawn through this much recent history; older habits are not the trend. */
export const WINDOW_DAYS = 90;
/** Less than this and one large copy is the whole "trend". */
export const MIN_SPAN_DAYS = 3;
export const MIN_SAMPLES = 4;

/**
 * The trend through the samples, by least squares, and what it implies.
 *
 * Pure. `now` and `size` are passed in so the same history gives the same
 * answer in a test and in production.
 */
export function forecast(samples: readonly UsageSample[], size: number, now: number): Forecast {
  const recent = samples
    .filter((s) => Number.isFinite(s.at) && Number.isFinite(s.used) && s.at <= now && s.at >= now - WINDOW_DAYS * DAY)
    .sort((a, b) => a.at - b.at);
  const spanDays = recent.length > 1 ? (recent[recent.length - 1].at - recent[0].at) / DAY : 0;
  const none: Forecast = {
    state: "insufficient",
    bytesPerDay: null,
    daysTo80: null,
    daysToFull: null,
    samples: recent.length,
    spanDays,
  };
  if (recent.length < MIN_SAMPLES || spanDays < MIN_SPAN_DAYS || !(size > 0)) return none;

  // Least squares on (days since the first sample, bytes used). Days rather
  // than milliseconds keeps the sums well inside what a double holds exactly.
  const t0 = recent[0].at;
  const n = recent.length;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (const s of recent) {
    const x = (s.at - t0) / DAY;
    sx += x;
    sy += s.used;
    sxx += x * x;
    sxy += x * s.used;
  }
  const denom = n * sxx - sx * sx;
  if (denom === 0) return none;
  const slope = (n * sxy - sx * sy) / denom;

  // Under a hundredth of a percent of the pool a day is more than 27 years to
  // fill from empty: not a date anyone should plan around.
  if (slope <= size * 0.0001) {
    return { state: "steady", bytesPerDay: slope, daysTo80: null, daysToFull: null, samples: n, spanDays };
  }

  // Measured from what is used now, not from where the line says it should
  // be: the line gives the rate, the latest sample gives the position.
  const used = recent[recent.length - 1].used;
  const until = (target: number): number => Math.max(0, (target - used) / slope);
  return {
    state: "growing",
    bytesPerDay: slope,
    daysTo80: until(size * 0.8),
    daysToFull: until(size),
    samples: n,
    spanDays,
  };
}

/* ------------------------------------------------------------------ history */

/** A year at the default sampling interval, with room to spare. */
const MAX_SAMPLES = 1600;

type HistoryFile = Record<string, Array<[number, number]>>;

let cache: HistoryFile | null = null;

const file = (): string => dataFile("FORECAST_FILE", "pool-usage.json");

function load(): HistoryFile {
  if (cache) return cache;
  cache = {};
  try {
    if (existsSync(file())) {
      const parsed: unknown = JSON.parse(readFileSync(file(), "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [key, rows] of Object.entries(parsed as Record<string, unknown>)) {
          if (!Array.isArray(rows)) continue;
          cache[key] = rows.filter(
            (r): r is [number, number] => Array.isArray(r) && typeof r[0] === "number" && typeof r[1] === "number",
          );
        }
      }
    }
  } catch {
    // History is a convenience. An unreadable file means the forecast starts
    // again, which it says in so many words ("not enough history yet").
    cache = {};
  }
  return cache;
}

/**
 * Note how full a pool is, unless it was noted recently.
 *
 * `key` is the server and the pool together, so two servers with a pool
 * called "tank" do not share a history. Returns whether a sample was written.
 */
export function recordUsage(key: string, used: number, size: number, at: number, minGapMs = 6 * 3600_000): boolean {
  if (!Number.isFinite(used) || !Number.isFinite(size) || size <= 0) return false;
  const all = load();
  const rows = (all[key] ??= []);
  const last = rows[rows.length - 1];
  if (last && at - last[0] < minGapMs) return false;
  rows.push([at, used]);
  if (rows.length > MAX_SAMPLES) rows.splice(0, rows.length - MAX_SAMPLES);
  writeState(file(), JSON.stringify(all));
  return true;
}

/** Everything remembered about one pool, oldest first. */
export function history(key: string): UsageSample[] {
  return (load()[key] ?? []).map(([at, used]) => ({ at, used }));
}

/** For tests: forget what was read from disk. */
export function resetForecastCache(): void {
  cache = null;
}
