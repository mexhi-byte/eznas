import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMock, type RunningMock } from "../mock/truenas-mock.js";
import { TrueNas } from "../server/truenas.js";
import { diskVerdict, driveKindOf, memberNeedsAttention } from "../server/disk-verdict.js";
import { recommendLayouts } from "../server/layout.js";
import { vdevMemberOf, wholeDiskOf, type PoolRow } from "../server/nas-shapes.js";
import { handleDiskRoutes, poolMembers } from "../server/routes/disks.js";
import { handleSnapshotRoutes, taskPatch } from "../server/routes/snapshots.js";
import { checkPoolCreate, handleStorageRoutes, nameFromPath, previousContents } from "../server/routes/storage.js";
import type { NasRouteContext } from "../server/routes/context.js";

// The pools route notes usage as it goes; keep that out of the real data folder.
process.env.FORECAST_FILE ??= join(mkdtempSync(join(tmpdir(), "eznas-guards-")), "pool-usage.json");

const GiB = 1024 ** 3;

describe("building a pool", () => {
  const unused = [
    { name: "sdg", size: 4000 * GiB, serial: "A1", partitions: [] },
    { name: "sdh", size: 4000 * GiB, serial: "A2", exported_zpool: "oldtank", partitions: [{}] },
    { name: "sdi", size: 4000 * GiB, serial: "A3", partitions: [{}, {}] },
  ];

  it("names what a not-empty drive holds", () => {
    expect(previousContents(unused[0])).toBeNull();
    expect(previousContents(unused[1])).toMatch(/disconnected pool "oldtank"/);
    expect(previousContents(unused[2])).toMatch(/2 partitions/);
  });

  it("needs the pool's name typed back", () => {
    expect(() => checkPoolCreate({ name: "tank2", disks: ["sdg"] }, unused)).toThrow(/confirm/);
    expect(() => checkPoolCreate({ name: "tank2", disks: ["sdg"], confirm: "tank" }, unused)).toThrow(/confirm/);
    expect(checkPoolCreate({ name: "tank2", disks: ["sdg"], confirm: "tank2" }, unused)).toEqual({
      name: "tank2",
      disks: ["sdg"],
      spares: [],
    });
  });

  it("refuses a drive the NAS does not list as unused", () => {
    expect(() => checkPoolCreate({ name: "t", disks: ["sda"], confirm: "t" }, unused)).toThrow(/not an unused drive/);
  });

  it("refuses a drive that holds something until it is named again", () => {
    expect(() => checkPoolCreate({ name: "t", disks: ["sdg", "sdh"], confirm: "t" }, unused)).toThrow(
      /sdh is not empty/,
    );
    expect(() =>
      checkPoolCreate({ name: "t", disks: ["sdg", "sdh"], confirm: "t", overwrite: ["sdi"] }, unused),
    ).toThrow(/sdh is not empty/);
    expect(
      checkPoolCreate({ name: "t", disks: ["sdg", "sdh"], confirm: "t", overwrite: ["sdh"] }, unused).disks,
    ).toEqual(["sdg", "sdh"]);
  });

  it("refuses a drive listed twice", () => {
    expect(() => checkPoolCreate({ name: "t", disks: ["sdg", "sdg"], confirm: "t" }, unused)).toThrow(/twice/);
  });
});

describe("names out of the URL", () => {
  it("decodes what the browser encoded", () => {
    expect(nameFromPath("my%20pool")).toBe("my pool");
    expect(nameFromPath("tank")).toBe("tank");
    expect(() => nameFromPath("%E0%A4%A")).toThrow(/not valid/);
  });
});

describe("pool members", () => {
  const pool = {
    name: "tank",
    status: "DEGRADED",
    healthy: false,
    size: 1,
    allocated: 0,
    free: 1,
    topology: {
      data: [
        {
          type: "RAIDZ1",
          status: "DEGRADED",
          children: [
            { type: "DISK", guid: "g1", disk: "sda", status: "ONLINE" },
            { type: "DISK", guid: "g2", disk: "sdb", status: "FAULTED" },
            { type: "DISK", guid: "g3", disk: null, status: "UNAVAIL" },
          ],
        },
      ],
      spare: [{ type: "DISK", guid: "g4", disk: "sdd", status: "AVAIL" }],
    },
  } as unknown as PoolRow;
  const disks = [
    { name: "sda", serial: "S-A", model: "M", size: 10 },
    { name: "sdb", serial: "S-B", model: "M", size: 10 },
    { name: "sdd", serial: "S-D", model: "M", size: 10 },
  ];

  it("counts a failed member as needing attention and a waiting spare as fine", () => {
    const m = poolMembers(pool, disks);
    expect(m.map((x) => [x.guid, x.needsAttention])).toEqual([
      ["g1", false],
      ["g2", true],
      ["g3", true],
      ["g4", false],
    ]);
  });

  it("asks for the serial, then the device, then the guid", () => {
    const m = poolMembers(pool, disks);
    expect(m.find((x) => x.guid === "g2")!.confirmWith).toBe("S-B");
    expect(m.find((x) => x.guid === "g3")!.confirmWith).toBe("g3");
    expect(poolMembers(pool, []).find((x) => x.guid === "g2")!.confirmWith).toBe("sdb");
  });

  it("treats spare states as healthy only for a spare", () => {
    expect(memberNeedsAttention("AVAIL", "spare")).toBe(false);
    expect(memberNeedsAttention("INUSE", "spare")).toBe(false);
    expect(memberNeedsAttention("FAULTED", "spare")).toBe(true);
    expect(memberNeedsAttention("AVAIL", "data")).toBe(true);
    expect(memberNeedsAttention("ONLINE", "data")).toBe(false);
    expect(memberNeedsAttention(null)).toBe(false);
  });
});

describe("drive verdicts", () => {
  const zfs = { pool: "tank", status: "ONLINE", readErrors: 0, writeErrors: 0, checksumErrors: 0, selfHealed: 0 };

  it("does not call a hot spare failed", () => {
    const v = diskVerdict({ zfs: { ...zfs, status: "AVAIL", role: "spare" }, tempC: 30, failedTests: 0 });
    expect(v.level).toBe("ok");
    expect(v.reasons[0]).toMatch(/hot spare/);
  });

  it("holds each kind of drive to its own temperatures", () => {
    expect(diskVerdict({ zfs, tempC: 52, failedTests: 0 }).level).toBe("bad");
    expect(diskVerdict({ zfs, tempC: 52, failedTests: 0, kind: "HDD" }).level).toBe("bad");
    expect(diskVerdict({ zfs, tempC: 52, failedTests: 0, kind: "SSD" }).level).toBe("ok");
    expect(diskVerdict({ zfs, tempC: 58, failedTests: 0, kind: "NVME" }).level).toBe("ok");
    expect(diskVerdict({ zfs, tempC: 68, failedTests: 0, kind: "NVME" }).level).toBe("warn");
    expect(diskVerdict({ zfs, tempC: 80, failedTests: 0, kind: "NVME" }).level).toBe("bad");
  });

  it("tells the kinds apart", () => {
    expect(driveKindOf("nvme0n1", "SSD")).toBe("NVME");
    expect(driveKindOf("sda", "SSD")).toBe("SSD");
    expect(driveKindOf("sda", "HDD")).toBe("HDD");
    expect(driveKindOf("sda", null)).toBe("HDD");
  });

  it("finds an NVMe member by its partition", () => {
    expect(wholeDiskOf("nvme0n1p2")).toBe("nvme0n1");
    expect(wholeDiskOf("nvme0n1")).toBe("nvme0n1");
    expect(wholeDiskOf("sdc1")).toBe("sdc");
    const pools = [
      { name: "fast", topology: { data: [{ type: "DISK", device: "nvme0n1p2", status: "ONLINE" }] } },
    ] as unknown as PoolRow[];
    expect(vdevMemberOf(pools, "nvme0n1")?.pool).toBe("fast");
  });
});

describe("layouts", () => {
  it("counts every byte of a stripe of mixed drives", () => {
    const stripe = recommendLayouts([
      { name: "a", size: 4 * GiB },
      { name: "b", size: 8 * GiB },
    ]).find((o) => o.layout === "STRIPE")!;
    expect(stripe.usable).toBe(12 * GiB);
    expect(stripe.summary).not.toMatch(/goes unused/);
  });

  it("does not call a mirror half of RAIDZ2 when it is not", () => {
    const six = recommendLayouts(Array.from({ length: 6 }, (_, i) => ({ name: `d${i}`, size: 4 * GiB })));
    const mirror = six.find((o) => o.layout === "MIRROR")!;
    expect(mirror.note).not.toMatch(/Half the space/);
    expect(mirror.note).toMatch(/4 GiB where RAIDZ2 with these 6 drives gives 16 GiB/);
  });
});

describe("editing a snapshot schedule", () => {
  const existing = {
    id: 1,
    dataset: "tank/media",
    allow_empty: false,
    schedule: { minute: "0", hour: "*", dom: "*", month: "*", dow: "*", begin: "09:00", end: "18:00" },
  };

  it("leaves alone what the form did not send", () => {
    const patch = taskPatch(existing, { lifetimeValue: 4, schedule: { minute: "0", hour: "2" } });
    expect(patch).not.toHaveProperty("allow_empty");
    expect(patch).not.toHaveProperty("dataset");
    expect(patch.lifetime_value).toBe(4);
    expect(patch.schedule).toEqual({
      minute: "0",
      hour: "2",
      dom: "*",
      month: "*",
      dow: "*",
      begin: "09:00",
      end: "18:00",
    });
  });

  it("changes skip-when-empty only when told to", () => {
    expect(taskPatch(existing, { allowEmpty: true }).allow_empty).toBe(true);
    expect(taskPatch(existing, {})).toEqual({});
  });
});

/* ------------------------------------------------- against the stand-in NAS */

let mock: RunningMock;
let nas: TrueNas;
beforeAll(async () => {
  mock = await startMock(0);
  nas = new TrueNas(mock.url, "1-mock");
  await nas.call("system.info");
});
afterAll(async () => {
  nas.close();
  await mock.close();
});

const me = { id: "acct", username: "admin", role: "admin" } as NasRouteContext["me"];
function drive(handler: (ctx: NasRouteContext) => Promise<boolean>, method: string, path: string, body?: unknown) {
  const out: { status?: number; body?: unknown } = {};
  const res = {
    writeHead(status: number) {
      out.status = status;
      return this;
    },
    end(s: string) {
      out.body = s ? JSON.parse(s) : undefined;
    },
  };
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  const url = new URL(`http://console.local${path}`);
  const run = handler({ path: url.pathname, method, url, req: req as never, res: res as never, nas, me });
  return { run, out };
}

describe("routes", () => {
  it("lists the unused drives with what they are and what they hold", async () => {
    const { run, out } = drive(handleStorageRoutes, "GET", "/api/pools/layouts");
    await run;
    const { drives } = out.body as { drives: Array<Record<string, unknown>> };
    expect(drives.length).toBeGreaterThan(0);
    for (const d of drives) {
      expect(d).toHaveProperty("serial");
      expect(d).toHaveProperty("model");
    }
    // The stand-in's one spare came out of another machine, as spares do.
    expect(drives[0].previous).toMatch(/1 partition from an earlier use/);
  });

  it("will not build a pool without the name typed back", async () => {
    const { run: list, out } = drive(handleStorageRoutes, "GET", "/api/pools/layouts");
    await list;
    const disks = (out.body as { drives: Array<{ name: string }> }).drives.map((d) => d.name);
    const { run } = drive(handleStorageRoutes, "POST", "/api/pools", { name: "new", layout: "STRIPE", disks });
    await expect(run).rejects.toThrow(/confirm/);
    const ok = drive(handleStorageRoutes, "POST", "/api/pools", {
      name: "new",
      layout: "STRIPE",
      disks,
      confirm: "new",
      overwrite: disks,
    });
    await ok.run;
    expect(ok.out.body).toHaveProperty("jobId");
  });

  it("will not build a pool over a drive that is in one", async () => {
    const { run } = drive(handleStorageRoutes, "POST", "/api/pools", {
      name: "new",
      layout: "STRIPE",
      disks: ["sda"],
      confirm: "new",
    });
    await expect(run).rejects.toThrow(/not an unused drive/);
  });

  it("will not take a working member offline, whatever is typed", async () => {
    const id = drive(handleDiskRoutes, "GET", "/api/pools/tank/replace/identify");
    await id.run;
    expect((id.out.body as { faulted: unknown[] }).faulted).toEqual([]);
    const pools = await nas.call<PoolRow[]>("pool.query", [[["name", "=", "tank"]]]);
    const disks = await nas.call<Array<Record<string, unknown>>>("disk.query");
    const member = poolMembers(pools[0], disks)[0];
    const wrong = drive(handleDiskRoutes, "POST", "/api/pools/tank/replace/offline", {
      label: member.guid,
      confirm: member.guid,
    });
    // The old confirmation — the label sent twice — no longer confirms.
    if (member.confirmWith !== member.guid) await expect(wrong.run).rejects.toThrow(/confirm/);
    const right = drive(handleDiskRoutes, "POST", "/api/pools/tank/replace/offline", {
      label: member.guid,
      confirm: member.confirmWith,
    });
    await expect(right.run).rejects.toThrow(/working/);
    const unknown = drive(handleDiskRoutes, "POST", "/api/pools/tank/replace/offline", { label: "nope", confirm: "x" });
    await expect(unknown.run).rejects.toThrow(/not a member/);
  });

  it("will not rebuild onto a drive in place of a working member", async () => {
    const pools = await nas.call<PoolRow[]>("pool.query", [[["name", "=", "tank"]]]);
    const member = poolMembers(pools[0], [])[0];
    const { run } = drive(handleDiskRoutes, "POST", "/api/pools/tank/replace/replace", {
      label: member.guid,
      disk: "sda",
      confirm: "sda",
    });
    await expect(run).rejects.toThrow(/nothing to replace/);
  });

  it("answers the full snapshot list newest first, and says it is complete", async () => {
    const { run, out } = drive(handleSnapshotRoutes, "GET", "/api/snapshots?full=1");
    await run;
    const body = out.body as { items: Array<{ createdAt: number | null }>; total: number; truncated: boolean };
    expect(body.truncated).toBe(false);
    expect(body.total).toBe(body.items.length);
    const times = body.items.map((s) => s.createdAt ?? 0);
    expect(times).toEqual([...times].sort((a, b) => b - a));
    // The bare list is still an array, for callers that only want rows.
    const bare = drive(handleSnapshotRoutes, "GET", "/api/snapshots");
    await bare.run;
    expect(Array.isArray(bare.out.body)).toBe(true);
  });

  it("will not delete a snapshot schedule without its dataset typed back", async () => {
    const list = drive(handleSnapshotRoutes, "GET", "/api/snapshot-tasks");
    await list.run;
    const task = (list.out.body as Array<{ id: number; dataset: string }>)[0];
    const bare = drive(handleSnapshotRoutes, "DELETE", `/api/snapshot-tasks?id=${task.id}`, {});
    await expect(bare.run).rejects.toThrow(/confirm/);
    const ok = drive(handleSnapshotRoutes, "DELETE", `/api/snapshot-tasks?id=${task.id}`, { confirm: task.dataset });
    expect(await ok.run).toBe(true);
  });

  it("answers a forecast for every pool", async () => {
    const { run, out } = drive(handleStorageRoutes, "GET", "/api/storage/forecast");
    await run;
    const rows = out.body as Array<{ pool: string; state: string; size: number; used: number }>;
    expect(rows.map((r) => r.pool)).toEqual(["tank", "fast"]);
    for (const r of rows) expect(["insufficient", "steady", "growing"]).toContain(r.state);
  });
});
