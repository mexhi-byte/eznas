import { describe, expect, it } from "vitest";
import { handleSafetyRoutes } from "../server/routes/safety.js";
import { handleSnapshotRoutes } from "../server/routes/snapshots.js";
import { handleSystemRoutes } from "../server/routes/system.js";
import { ctxFor, fakeNas } from "./nasroutes-harness.js";

/**
 * Answers a real TrueNAS 25.04.2 gave that the console passed on badly.
 *
 * Each fake below answers the way that NAS did, in its words.
 */

describe("adding a cloud account", () => {
  const SECRET = "K004-the-application-key-itself";
  // The NAS answers a create with the whole record, the key included.
  const record = { id: 7, name: "Backblaze", provider: { type: "B2", account: "0041f2", key: SECRET } };
  const body = { name: "Backblaze", provider: "b2", attributes: { account: "0041f2", key: SECRET } };

  it("does not read the secret back to the browser that sent it", async () => {
    const nas = fakeNas({ "cloudsync.credentials.create": record });
    const { ctx, res } = ctxFor(nas, "POST", "/api/safety/cloud/credentials", body);
    expect(await handleSafetyRoutes(ctx)).toBe(true);
    expect(JSON.stringify(res.out.body)).not.toContain(SECRET);
    expect(res.out.body).toEqual({ id: { id: 7, name: "Backblaze", provider: "B2" } });
    // It did reach the NAS, which is the one place it belongs.
    expect(JSON.stringify(nas.calls[0].params)).toContain(SECRET);
  });

  it("does not read it back from an older NAS either", async () => {
    // Before 25.04 the provider and its attributes were sent apart, and came back apart.
    const nas = fakeNas({
      "cloudsync.credentials.create": (params: unknown[]) => {
        if (typeof (params[0] as { provider: unknown }).provider !== "string") throw new Error("[EINVAL] provider");
        return { id: 8, name: "Backblaze", provider: "B2", attributes: { account: "0041f2", key: SECRET } };
      },
    });
    const { ctx, res } = ctxFor(nas, "POST", "/api/safety/cloud/credentials", body);
    await handleSafetyRoutes(ctx);
    expect(JSON.stringify(res.out.body)).not.toContain(SECRET);
    expect(res.out.body).toMatchObject({ id: { id: 8, name: "Backblaze" } });
  });
});

describe("memory history", () => {
  const GiB = 1024 ** 3;
  const T = 1_800_000_000;
  const history = async (data: number[][]) => {
    const nas = fakeNas({
      "reporting.netdata_get_data": [{ name: "memory", legend: ["time", "available"], data, start: T, end: T + 600 }],
      "system.info": { physmem: 16 * GiB },
    });
    const { ctx, res } = ctxFor(nas, "GET", "/api/history?metric=memory&unit=HOUR");
    await handleSystemRoutes(ctx);
    return res.out.body as { points: Array<{ t: number; v: number[] }>; summary: { max: number } | null };
  };

  it("leaves out the seconds the NAS was not running for", async () => {
    // Switched off until T+2: the NAS reports those seconds as nothing
    // available, which is not the same as everything being in use.
    const { points, summary } = await history([
      [T, 0],
      [T + 1, 0],
      [T + 2, 4 * GiB],
      [T + 3, 4 * GiB],
    ]);
    expect(points.map((p) => p.t)).toEqual([(T + 2) * 1000, (T + 3) * 1000]);
    expect(points.every((p) => p.v[0] === 75)).toBe(true);
    // It drew as a wall at 100% before the last boot.
    expect(summary?.max).toBe(75);
  });

  it("does not let them drag down the average of the stretch they fall in", async () => {
    // A week is more rows than there are points on the graph, so rows are averaged.
    const rows = Array.from({ length: 320 }, (_, i) => [T + i, i % 2 ? 4 * GiB : 0]);
    const { points } = await history(rows);
    expect(points).toHaveLength(160);
    expect(points.every((p) => p.v[0] === 75)).toBe(true);
  });

  it("draws nothing for a day the NAS spent switched off", async () => {
    const { points, summary } = await history([
      [T, 0],
      [T + 1, 0],
    ]);
    expect(points).toEqual([]);
    expect(summary).toBeNull();
  });
});

describe("what the NAS says about a snapshot it will not touch", () => {
  const ID = "tank/family@before-holiday";
  const refusing = (method: string, message: string) =>
    fakeNas({
      [method]: () => {
        throw new Error(message);
      },
    });

  it("names the folder made from a snapshot that cannot be deleted", async () => {
    const nas = refusing(
      "zfs.snapshot.delete",
      `[EFAULT] Failed to delete snapshot: cannot destroy '${ID}': snapshot has dependent clones: tank/family-restored`,
    );
    const { ctx } = ctxFor(nas, "DELETE", `/api/snapshots?id=${encodeURIComponent(ID)}`, { confirm: ID });
    const refused = handleSnapshotRoutes(ctx);
    await expect(refused).rejects.toThrow(
      `${ID} cannot be deleted yet: tank/family-restored was made from it and still depends on it.`,
    );
    // Not the NAS's own sentence, which goes on to suggest a flag.
    await expect(refused).rejects.not.toThrow(/EFAULT|cannot destroy/);
  });

  it("lists the newer snapshots a rollback would delete, and says how to agree to it", async () => {
    const nas = refusing(
      "zfs.snapshot.rollback",
      [
        `[EFAULT] Failed to rollback snapshot: cannot rollback to '${ID}': more recent snapshots or bookmarks exist`,
        "use '-r' to force deletion of the following snapshots and bookmarks:",
        "tank/family@auto-2026-12-24",
        "tank/family@auto-2026-12-25",
      ].join("\n"),
    );
    const { ctx } = ctxFor(nas, "POST", "/api/snapshots/rollback", { id: ID, confirm: ID });
    const refused = handleSnapshotRoutes(ctx);
    await expect(refused).rejects.toThrow(
      `There are newer snapshots than ${ID} (tank/family@auto-2026-12-24, tank/family@auto-2026-12-25).`,
    );
    await expect(refused).rejects.toThrow(/also delete newer snapshots/);
    await expect(refused).rejects.not.toThrow(/use '-r'/);
    // Refused by the NAS, and not tried again with more force behind it.
    expect(nas.methods().filter((m) => m === "zfs.snapshot.rollback")).toHaveLength(1);
    expect(nas.calls.at(-1)!.params[1]).toEqual({ force: false, recursive: false, recursive_clones: false });
  });

  it("passes on anything else the NAS says as it said it", async () => {
    for (const [method, verb, path, body] of [
      ["zfs.snapshot.delete", "DELETE", `/api/snapshots?id=${encodeURIComponent(ID)}`, { confirm: ID }],
      ["zfs.snapshot.rollback", "POST", "/api/snapshots/rollback", { id: ID, confirm: ID }],
    ] as const) {
      const { ctx } = ctxFor(refusing(method, "[EBUSY] dataset is busy"), verb, path, body);
      await expect(handleSnapshotRoutes(ctx)).rejects.toThrow("[EBUSY] dataset is busy");
    }
  });
});
