import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ctxFor, fakeNas } from "./nasroutes-harness";

/**
 * The last day of the drives, beside processor, memory and network.
 *
 * The NAS keeps a graph per drive. The home screen wants one line — were the
 * disks busy overnight — so the route asks for all of them at once and adds
 * them up.
 */

const dir = mkdtempSync(join(tmpdir(), "eznas-history-"));
process.env.SETTINGS_FILE = join(dir, "settings.json");
process.env.EVENTS_FILE = join(dir, "events.json");
process.env.DATA_DIR = dir;

const { handleSystemRoutes } = await import("../server/routes/system.js");

async function history(nas: ReturnType<typeof fakeNas>, query: string) {
  const { ctx, res } = ctxFor(nas, "GET", `/api/history?${query}`);
  await handleSystemRoutes(ctx);
  return res.out.body as {
    series: string[];
    points: Array<{ t: number; v: number[] }>;
    summary: { min: number; max: number; mean: number; from: number; to: number } | null;
  };
}

const graphs = [
  { name: "cpu", identifiers: null },
  { name: "disk", identifiers: ["HDD | one | {serial}A", "HDD | two | {serial}B"] },
];

describe("disk history", () => {
  it("adds every drive together, from one call", async () => {
    const nas = fakeNas({
      "reporting.netdata_graphs": graphs,
      "reporting.netdata_get_data": () => [
        {
          name: "disk",
          legend: ["time", "reads", "writes"],
          start: 100,
          end: 102,
          data: [
            [100, 10, 1],
            [101, 20, 2],
            [102, 30, 3],
          ],
        },
        // A drive that was added later: a shorter history, and a gap in it.
        {
          name: "disk",
          legend: ["time", "reads", "writes"],
          start: 101,
          end: 102,
          data: [
            [101, 5, null],
            [102, 7, 40],
          ],
        },
      ],
    });
    const h = await history(nas, "metric=disk&unit=DAY");
    expect(h.series).toEqual(["read", "written"]);
    expect(h.points).toEqual([
      { t: 100_000, v: [10, 1] },
      { t: 101_000, v: [25, 2] },
      { t: 102_000, v: [37, 43] },
    ]);
    expect(h.summary).toMatchObject({ min: 1, max: 43, from: 100_000, to: 102_000 });

    const data = nas.calls.filter((c) => c.method === "reporting.netdata_get_data");
    expect(data).toHaveLength(1);
    expect(data[0].params).toEqual([
      [
        { name: "disk", identifier: "HDD | one | {serial}A" },
        { name: "disk", identifier: "HDD | two | {serial}B" },
      ],
      { unit: "DAY", page: 1 },
    ]);
  });

  it("downsamples a day into a line's worth of points", async () => {
    const rows = Array.from({ length: 3000 }, (_, i) => [1000 + i * 29, 100, 50]);
    const nas = fakeNas({
      "reporting.netdata_graphs": graphs,
      "reporting.netdata_get_data": () => [
        { name: "disk", start: 1000, end: 88_000, data: rows },
        { name: "disk", start: 1000, end: 88_000, data: rows },
      ],
    });
    const h = await history(nas, "metric=disk");
    expect(h.points.length).toBeGreaterThan(50);
    expect(h.points.length).toBeLessThanOrEqual(160);
    expect(h.points[0].v).toEqual([200, 100]);
  });

  it("is empty, not an error, on a NAS that keeps no disk graphs", async () => {
    const nas = fakeNas({ "reporting.netdata_graphs": [{ name: "cpu", identifiers: null }] });
    const h = await history(nas, "metric=disk");
    expect(h).toMatchObject({ points: [], series: [], summary: null });
    expect(nas.methods()).not.toContain("reporting.netdata_get_data");
  });
});

describe("a history that does not exist", () => {
  it("is refused in a sentence that names the ones that do", async () => {
    const nas = fakeNas();
    await expect(history(nas, "metric=pool")).rejects.toThrow(
      'There is no "pool" history. The NAS keeps one for cpu, memory, network, disk.',
    );
    expect(nas.calls).toEqual([]);
  });
});
