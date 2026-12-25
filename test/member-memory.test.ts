import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ctxFor, type fakeNas as harnessNas } from "./nasroutes-harness";
import type { PoolRow } from "../server/nas-shapes";

/**
 * Which drive a pool member was, once the NAS can no longer say.
 *
 * A pulled or dead member came up in the replace dialog as a guid with
 * "unknown" three times over — at the one moment the serial matters, because
 * somebody is about to take a drive out of a pool with no redundancy left.
 */

const dir = mkdtempSync(join(tmpdir(), "eznas-members-"));
process.env.SETTINGS_FILE = join(dir, "settings.json");
process.env.EVENTS_FILE = join(dir, "events.json");
process.env.DATA_DIR = dir;

const GB = 1024 ** 3;
const drive = (name: string, serial: string) => ({
  name,
  serial,
  model: "WD Red",
  size: 4000 * GB,
  identifier: `{serial}${serial}`,
});
const leaf = (guid: string, disk: string | null, status = "ONLINE") => ({
  type: "DISK",
  guid,
  disk,
  status,
  children: [],
});
const mirror = (name: string, leaves: unknown[], healthy = true) => ({
  id: 1,
  name,
  status: healthy ? "ONLINE" : "DEGRADED",
  healthy,
  size: 100,
  allocated: 10,
  topology: { data: [{ type: "MIRROR", guid: "m0", status: "ONLINE", children: leaves }], spare: [] },
});

let conn = { id: "m0", name: "Attic", isDefault: true };
let disks = [drive("sda", "S-A"), drive("sdb", "S-B")];
let pools: unknown[] = [];
const asked: Array<{ method: string; params: unknown[] }> = [];
const nas = {
  connected: true,
  lastError: null,
  async call(method: string, params: unknown[] = []) {
    asked.push({ method, params });
    switch (method) {
      case "disk.details":
        return { used: disks, unused: [] };
      case "disk.query":
        return disks;
      case "pool.query":
        return pools;
      case "disk.temperatures":
        return {};
      case "app.query":
        return [];
      case "pool.offline":
        return true;
      default:
        throw new Error(`unexpected ${method}`);
    }
  },
};

vi.mock("../server/store.js", () => ({
  locked: () => false,
  keyExpiryNotices: () => [],
  all: () => [conn],
  get: () => conn,
  clientFor: () => nas,
  encrypt: (s: string) => s,
  decrypt: (s: string) => s,
}));
vi.mock("../server/webhooks.js", () => ({ deliver: async () => {} }));
vi.mock("../server/self-update.js", () => ({ check: async () => ({ updateAvailable: false, latest: null }) }));

const settings = await import("../server/settings.js");
const watcher = await import("../server/monitors.js");
const { handleDiskRoutes, poolMembers } = await import("../server/routes/disks.js");

const onDisk = (): Record<string, { device: string; serial: string }> =>
  JSON.parse(readFileSync(join(dir, "members.json"), "utf8")) as Record<string, { device: string; serial: string }>;

async function route(method: string, path: string, body?: unknown) {
  const { ctx, res } = ctxFor(nas as unknown as ReturnType<typeof harnessNas>, method, path, body);
  await handleDiskRoutes(ctx);
  return res.out.body as Record<string, unknown>;
}

let n = 0;
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  conn = { id: `m${++n}`, name: "Attic", isDefault: true };
  disks = [drive("sda", "S-A"), drive("sdb", "S-B")];
  pools = [mirror("tank", [leaf("g1", "sda"), leaf("g2", "sdb")])];
  asked.length = 0;
  settings.patch({ notify: { ...settings.get().notify, email: false, webhooks: [], watchDisks: true } });
});

/** The second drive dies: gone from the NAS, still a member of the pool. */
function pullSdb(): void {
  disks = [drive("sda", "S-A")];
  pools = [mirror("tank", [leaf("g1", "sda"), leaf("g2", null, "UNAVAIL")], false)];
}

describe("the watcher", () => {
  it("writes down the drive behind each member while it can be read", async () => {
    await watcher.runNow();
    expect(watcher.lastSeenMember(conn.id, "tank", "g2")).toMatchObject({
      device: "sdb",
      model: "WD Red",
      serial: "S-B",
      size: 4000 * GB,
    });
    expect(onDisk()[`${conn.id}/tank/g2`]).toMatchObject({ device: "sdb", serial: "S-B" });
  });

  it("still knows it after the drive has gone", async () => {
    await watcher.runNow();
    pullSdb();
    await watcher.runNow();
    await watcher.runNow();
    expect(watcher.lastSeenMember(conn.id, "tank", "g2")).toMatchObject({ device: "sdb", serial: "S-B" });
    expect(onDisk()[`${conn.id}/tank/g2`]).toMatchObject({ serial: "S-B" });
  });

  it("does not rewrite the file on every check when nothing has changed", async () => {
    await watcher.runNow();
    const first = watcher.lastSeenMember(conn.id, "tank", "g1")!.at;
    vi.useFakeTimers({ now: Date.now() + 5 * 60_000 });
    try {
      await watcher.runNow();
      expect(watcher.lastSeenMember(conn.id, "tank", "g1")!.at).toBe(first);
      vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
      await watcher.runNow();
      expect(watcher.lastSeenMember(conn.id, "tank", "g1")!.at).toBeGreaterThan(first);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets a member once it has been replaced", async () => {
    await watcher.runNow();
    disks = [drive("sda", "S-A"), drive("sdc", "S-C")];
    pools = [mirror("tank", [leaf("g1", "sda"), leaf("g9", "sdc")])];
    await watcher.runNow();
    expect(watcher.lastSeenMember(conn.id, "tank", "g2")).toBeNull();
    expect(watcher.lastSeenMember(conn.id, "tank", "g9")).toMatchObject({ serial: "S-C" });
  });

  it("keeps what it knows about a pool the NAS has not listed this time", async () => {
    await watcher.runNow();
    pools = [];
    await watcher.runNow();
    expect(watcher.lastSeenMember(conn.id, "tank", "g2")).toMatchObject({ serial: "S-B" });
  });

  it("reads the drives itself when the disk check is switched off", async () => {
    settings.patch({ notify: { ...settings.get().notify, watchDisks: false } });
    await watcher.runNow();
    expect(watcher.lastSeenMember(conn.id, "tank", "g1")).toMatchObject({ serial: "S-A" });
  });

  it("has it back after the console restarts", async () => {
    await watcher.runNow();
    pullSdb();
    expect(existsSync(join(dir, "members.json"))).toBe(true);
    vi.resetModules();
    const again = await import("../server/monitors.js");
    expect(again.lastSeenMember(conn.id, "tank", "g2")).toMatchObject({ device: "sdb", serial: "S-B" });
  });
});

describe("the replace dialog", () => {
  it("is told what a missing member was last seen as, apart from what is read now", async () => {
    await watcher.runNow();
    pullSdb();
    const id = await route("GET", "/api/pools/tank/replace/identify");
    const faulted = id.faulted as Array<Record<string, unknown>>;
    expect(faulted).toHaveLength(1);
    expect(faulted[0]).toMatchObject({
      guid: "g2",
      device: null,
      serial: null,
      model: null,
      size: null,
      lastSeen: { device: "sdb", model: "WD Red", serial: "S-B", size: 4000 * GB },
      confirmWith: "S-B",
    });
  });

  it("takes the remembered serial, and not the guid, as the confirmation", async () => {
    await watcher.runNow();
    pullSdb();
    await expect(route("POST", "/api/pools/tank/replace/offline", { label: "g2", confirm: "g2" })).rejects.toThrow();
    expect(asked.some((c) => c.method === "pool.offline")).toBe(false);
    await route("POST", "/api/pools/tank/replace/offline", { label: "g2", confirm: "S-B" });
    expect(asked.filter((c) => c.method === "pool.offline").map((c) => c.params)).toEqual([[1, { label: "g2" }]]);
  });

  it("has nothing to add for a member nobody ever saw", async () => {
    pullSdb();
    const id = await route("GET", "/api/pools/tank/replace/identify");
    expect((id.faulted as Array<Record<string, unknown>>)[0]).toMatchObject({ lastSeen: null, confirmWith: "g2" });
  });

  it("describes a member the NAS can read by what it says now", () => {
    const pool = mirror("tank", [leaf("g1", "sda"), leaf("g2", "sdb", "FAULTED")], false) as unknown as PoolRow;
    const stale = () => ({ device: "sdz", model: "Old", serial: "OLD", size: 1, at: 1 });
    const m = poolMembers(pool, disks, stale).find((x) => x.guid === "g2")!;
    expect(m).toMatchObject({ serial: "S-B", lastSeen: null, confirmWith: "S-B" });
  });
});
