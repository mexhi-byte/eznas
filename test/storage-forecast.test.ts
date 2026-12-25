import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { forecast, history, recordUsage, resetForecastCache, type UsageSample } from "../server/forecast.js";

const DAY = 86_400_000;
const GiB = 1024 ** 3;
const NOW = Date.UTC(2026, 11, 24);

/** One sample a day for `days` days, ending now, growing by `perDay`. */
function line(days: number, start: number, perDay: number): UsageSample[] {
  return Array.from({ length: days + 1 }, (_, i) => ({ at: NOW - (days - i) * DAY, used: start + perDay * i }));
}

describe("forecast", () => {
  it("says nothing with too little history", () => {
    expect(forecast([], 1000 * GiB, NOW).state).toBe("insufficient");
    expect(forecast(line(1, 100 * GiB, GiB), 1000 * GiB, NOW).state).toBe("insufficient");
    // Many samples inside one afternoon are still one afternoon.
    const burst = Array.from({ length: 20 }, (_, i) => ({ at: NOW - i * 60_000, used: 100 * GiB + i * GiB }));
    expect(forecast(burst, 1000 * GiB, NOW).state).toBe("insufficient");
  });

  it("finds the rate and the days left on a steady climb", () => {
    // 500 GiB used of 1000, growing 5 GiB a day: 100 days to full, 60 to 80%.
    const f = forecast(line(30, 350 * GiB, 5 * GiB), 1000 * GiB, NOW);
    expect(f.state).toBe("growing");
    expect(f.bytesPerDay).toBeCloseTo(5 * GiB, -3);
    expect(f.daysToFull).toBeCloseTo(100, 3);
    expect(f.daysTo80).toBeCloseTo(60, 3);
    expect(f.samples).toBe(31);
    expect(f.spanDays).toBeCloseTo(30, 6);
  });

  it("reports zero days to 80% once past it, not a negative number", () => {
    const f = forecast(line(10, 880 * GiB, 2 * GiB), 1000 * GiB, NOW);
    expect(f.daysTo80).toBe(0);
    expect(f.daysToFull).toBeCloseTo(50, 3);
  });

  it("calls a flat or emptying pool steady, with no date", () => {
    const flat = forecast(line(30, 400 * GiB, 0), 1000 * GiB, NOW);
    expect(flat).toMatchObject({ state: "steady", daysToFull: null, daysTo80: null });
    const emptying = forecast(line(30, 400 * GiB, -GiB), 1000 * GiB, NOW);
    expect(emptying.state).toBe("steady");
    expect(emptying.bytesPerDay).toBeLessThan(0);
  });

  it("draws the line through recent history only", () => {
    // A year flat, then the last 30 days growing: the recent rate is the trend.
    const old = Array.from({ length: 200 }, (_, i) => ({ at: NOW - (300 - i) * DAY, used: 100 * GiB }));
    const f = forecast([...old, ...line(30, 100 * GiB, 10 * GiB)], 1000 * GiB, NOW);
    expect(f.state).toBe("growing");
    expect(f.bytesPerDay!).toBeGreaterThan(7 * GiB);
  });

  it("ignores samples from the future and unsorted input", () => {
    const shuffled = [...line(20, 100 * GiB, GiB)].reverse();
    shuffled.push({ at: NOW + 5 * DAY, used: 999 * GiB });
    const f = forecast(shuffled, 1000 * GiB, NOW);
    expect(f.bytesPerDay).toBeCloseTo(GiB, -3);
  });
});

describe("usage history", () => {
  const dir = mkdtempSync(join(tmpdir(), "eznas-forecast-"));
  const file = join(dir, "pool-usage.json");
  beforeEach(() => {
    process.env.FORECAST_FILE = file;
    rmSync(file, { force: true });
    resetForecastCache();
  });
  afterAll(() => {
    delete process.env.FORECAST_FILE;
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps one sample per interval and survives a restart", () => {
    expect(recordUsage("a:tank", 10, 100, NOW, 6 * 3600_000)).toBe(true);
    // Twenty minutes later: too soon.
    expect(recordUsage("a:tank", 11, 100, NOW + 20 * 60_000, 6 * 3600_000)).toBe(false);
    expect(recordUsage("a:tank", 12, 100, NOW + 7 * 3600_000, 6 * 3600_000)).toBe(true);
    resetForecastCache();
    expect(history("a:tank")).toEqual([
      { at: NOW, used: 10 },
      { at: NOW + 7 * 3600_000, used: 12 },
    ]);
    expect(JSON.parse(readFileSync(file, "utf8"))["a:tank"]).toHaveLength(2);
  });

  it("keeps two servers' pools of the same name apart", () => {
    recordUsage("a:tank", 10, 100, NOW);
    recordUsage("b:tank", 90, 100, NOW);
    expect(history("a:tank")[0].used).toBe(10);
    expect(history("b:tank")[0].used).toBe(90);
    expect(history("c:tank")).toEqual([]);
  });

  it("refuses a nonsense reading", () => {
    expect(recordUsage("a:tank", Number.NaN, 100, NOW)).toBe(false);
    expect(recordUsage("a:tank", 10, 0, NOW)).toBe(false);
  });
});
