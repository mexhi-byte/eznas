import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMock, type RunningMock } from "../mock/truenas-mock.js";
import { sval, type PoolRow } from "../server/nas-shapes.js";
import { handleDiskRoutes } from "../server/routes/disks.js";
import { handleStorageRoutes } from "../server/routes/storage.js";
import type { NasRouteContext } from "../server/routes/context.js";
import type { Connection } from "../server/store.js";
import { TrueNas } from "../server/truenas.js";
import { uploadTo } from "../server/upload.js";

/**
 * What a real TrueNAS 25.04.2 does that the stand-in used to get wrong.
 *
 * Each of these was a feature that passed every test and failed on the first
 * real NAS, because the stand-in was kinder than the thing it stands in for.
 * It now refuses what the NAS refuses and leaves out what the NAS leaves out,
 * and these run the console's own code against it — so the next change that
 * only works against a forgiving NAS fails here.
 */

// The pools route notes usage as it goes; keep that out of the real data folder.
process.env.FORECAST_FILE ??= join(mkdtempSync(join(tmpdir(), "eznas-reality-")), "pool-usage.json");

let mock: RunningMock;
let nas: TrueNas;
let conn: Connection;

beforeAll(async () => {
  mock = await startMock(0);
  nas = new TrueNas(mock.url, "1-mock");
  await nas.call("system.info");
  conn = { id: "c", url: mock.url, fingerprint: null } as Connection;
});
afterAll(async () => {
  nas.close();
  mock.server.closeAllConnections();
  await mock.close();
});

const me = { id: "acct", username: "admin", role: "admin" } as NasRouteContext["me"];

function drive(
  handler: (ctx: NasRouteContext) => Promise<boolean>,
  method: string,
  path: string,
  body?: unknown,
  through: unknown = nas,
) {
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
  const run = handler({
    path: url.pathname,
    method,
    url,
    req: req as never,
    res: res as never,
    nas: through as TrueNas,
    me,
  });
  return { run, out };
}

describe("the upload endpoint", () => {
  const send = async (authorization: string) => {
    const res = await fetch(`${mock.url.replace(/^ws/, "http").replace("/api/current", "")}/_upload`, {
      method: "POST",
      headers: { authorization, "content-type": "multipart/form-data; boundary=x" },
      body: "--x--\r\n",
    });
    return { status: res.status, text: await res.text() };
  };

  it("takes a one-time token only when it is called a Token", async () => {
    const token = await nas.call<string>("auth.generate_token", [300, {}, false]);
    // To the NAS a Bearer credential is an API key, and this is not one.
    expect(await send(`Bearer ${token}`)).toEqual({ status: 401, text: "Invalid API key" });
    expect((await send(`Token ${token}`)).status).toBe(200);
    expect(await send("Token made-up")).toEqual({ status: 403, text: "Invalid token" });
    expect((await send("Bearer 1-mock")).status).toBe(200);
  });

  it("is given the token the way it wants it, so a file arrives", async () => {
    // Sent as Bearer this ended "the NAS refused the upload (401) Invalid API key".
    await expect(
      uploadTo(nas, conn, "/mnt/tank/family/a.txt", Readable.from([Buffer.from("hello")]), 5),
    ).resolves.toBeUndefined();
  });
});

describe("dataset properties", () => {
  it("arrive without `referenced`, and with unset ones as an object holding null", async () => {
    const rows = await nas.call<Array<Record<string, unknown>>>("pool.dataset.query", [[["id", "=", "tank/media"]]]);
    expect(rows[0]).not.toHaveProperty("referenced");
    expect(rows[0].usedbydataset).toMatchObject({ parsed: expect.any(Number) });
    expect(rows[0].key_format).toMatchObject({ value: null });
    expect(rows[0].quota).toMatchObject({ value: null, parsed: null });
  });

  it('reads an unset property as nothing, not as the word "null"', () => {
    expect(sval({ parsed: "none", rawvalue: "none", value: null })).toBeNull();
    expect(sval({ value: undefined })).toBeNull();
    expect(sval({ value: "PASSPHRASE" })).toBe("PASSPHRASE");
    expect(sval("lz4")).toBe("lz4");
  });

  it("become a list with a size for every folder and a key format only where there is one", async () => {
    const { run, out } = drive(handleStorageRoutes, "GET", "/api/datasets");
    await run;
    const rows = out.body as Array<{ name: string; keyFormat: string | null; referenced: number | null }>;
    const media = rows.find((r) => r.name === "tank/media")!;
    // "null", the string, made every folder look encrypted with a format called null.
    expect(media.keyFormat).toBeNull();
    // What the folder itself holds, from `usedbydataset`; it was null on a real NAS.
    expect(media.referenced).toBeGreaterThan(0);
    expect(rows.find((r) => r.name === "tank/private")!.keyFormat).toBe("PASSPHRASE");
    expect(rows.every((r) => typeof r.referenced === "number")).toBe(true);
  });
});

describe("a spare drive that is not empty", () => {
  type Details = { used: Array<{ partitions: unknown[] }>; unused: Array<{ name: string; partitions: unknown[] }> };

  it("shows its partitions only to a caller who asks for them", async () => {
    for (const params of [[], [{}], [{ join_partitions: false }]]) {
      const bare = await nas.call<Details>("disk.details", params);
      expect([...bare.used, ...bare.unused].every((d) => d.partitions.length === 0)).toBe(true);
    }
    const joined = await nas.call<Details>("disk.details", [{ join_partitions: true }]);
    expect(joined.used.every((d) => d.partitions.length > 0)).toBe(true);
    expect(joined.unused.find((d) => d.name === "sde")!.partitions).toHaveLength(1);
  });

  it("is not built into a pool until it is named as one to erase", async () => {
    const body = { name: "new", layout: "STRIPE", disks: ["sde"], confirm: "new" };
    // Without the partitions the drive looked blank and this went straight through.
    await expect(drive(handleStorageRoutes, "POST", "/api/pools", body).run).rejects.toThrow(
      /sde is not empty\. Has 1 partition/,
    );
    const agreed = drive(handleStorageRoutes, "POST", "/api/pools", { ...body, overwrite: ["sde"] });
    await agreed.run;
    expect(agreed.out.body).toHaveProperty("jobId");
  });

  it("is described as such where a drive is chosen", async () => {
    const layouts = drive(handleStorageRoutes, "GET", "/api/pools/layouts");
    await layouts.run;
    expect((layouts.out.body as { drives: Array<{ previous: string | null }> }).drives[0].previous).toMatch(
      /1 partition/,
    );
    for (const [method, step] of [
      ["GET", "identify"],
      ["POST", "scan"],
    ]) {
      const { run, out } = drive(
        handleDiskRoutes,
        method,
        `/api/pools/tank/replace/${step}`,
        method === "POST" ? {} : undefined,
      );
      await run;
      expect((out.body as { spare: Array<{ previous: string | null }> }).spare[0].previous).toMatch(/1 partition/);
    }
  });
});

describe("replacing a failed drive", () => {
  /**
   * The stand-in's pool is healthy, and a healthy member is never replaced.
   * This is the same NAS with one member of tank reported as failed; every
   * other answer, and every refusal, is the stand-in's own.
   */
  const calls: Array<{ method: string; params: unknown[] }> = [];
  let failed = "";
  const degraded = {
    call: async (method: string, params: unknown[] = []) => {
      const answer = await nas.call<unknown>(method, params);
      if (method !== "pool.query") return answer;
      const pools = structuredClone(answer) as PoolRow[];
      const leaf = (pools.find((p) => p.name === "tank")?.topology?.data?.[0]?.children ?? [])[0] as
        { status?: string; guid?: string } | undefined;
      if (leaf) {
        leaf.status = "FAULTED";
        failed = String(leaf.guid);
      }
      return pools;
    },
    startJob: async (method: string, params: unknown[] = []) => {
      calls.push({ method, params });
      return nas.startJob(method, params);
    },
  };
  const replace = (extra: Record<string, unknown>) =>
    drive(
      handleDiskRoutes,
      "POST",
      "/api/pools/tank/replace/replace",
      { label: failed, disk: "sde", confirm: "ZDH1K9Q2", ...extra },
      degraded,
    );

  beforeAll(async () => {
    await degraded.call("pool.query");
  });

  it("is refused by the NAS when the new drive is named by its device", async () => {
    await expect(nas.call("pool.replace", [1, { label: failed, disk: "sde" }])).rejects.toThrow(/Disk 'sde' not found/);
  });

  it("does not start over a drive that holds something until that is agreed to", async () => {
    await expect(replace({}).run).rejects.toThrow(/sde is not empty\. Has 1 partition/);
    expect(calls).toEqual([]);
  });

  it("names the new drive to the NAS by identifier, which is what it accepts", async () => {
    const { run, out } = replace({ force: true });
    await run;
    expect(out.body).toHaveProperty("jobId");
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("pool.replace");
    expect(calls[0].params[1]).toMatchObject({ label: failed, disk: "{serial}ZDH1K9Q2", force: true });
  });
});
