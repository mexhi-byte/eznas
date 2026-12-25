import { createServer, type Server } from "node:http";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * The small problems the live test on a real NAS turned up, one group each.
 *
 * None of them lost anything. Each was an answer that was slower, rawer or
 * quieter than it had to be: a job started for nothing, a NAS error passed on
 * as it came, a button that did nothing and did not say so.
 */

const expectAppChange = vi.fn();
vi.mock("../server/monitors.js", () => ({ expectAppChange }));
const conn = { id: "nas-a", name: "a", url: "ws://127.0.0.1:1/api/current", fingerprint: null };
vi.mock("../server/store.js", async (orig) => ({
  ...(await orig<typeof import("../server/store.js")>()),
  get: () => conn,
  sudoPasswordFor: () => null,
}));

const { handleAppRoutes } = await import("../server/routes/apps.js");
const { handleFileRoutes } = await import("../server/routes/files.js");
const { handleNetworkRoutes } = await import("../server/routes/network.js");
const { handleSafetyRoutes } = await import("../server/routes/safety.js");
const { handleShareRoutes } = await import("../server/routes/shares.js");
const { handleSnapshotRoutes } = await import("../server/routes/snapshots.js");
const { checkPoolCreate, handleStorageRoutes } = await import("../server/routes/storage.js");
const { ctxFor, fakeNas } = await import("./nasroutes-harness.js");

type Fake = ReturnType<typeof fakeNas>;
const paramsOf = (nas: Fake, method: string) => nas.calls.find((c) => c.method === method)?.params;

/* ------------------------------------------------------------------ upload */

describe("a small upload", () => {
  let server: Server;
  beforeAll(async () => {
    // The NAS's /_upload, which takes the file and says so.
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => res.writeHead(200).end("ok"));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    conn.url = `ws://127.0.0.1:${(server.address() as { port: number }).port}/api/current`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  const upload = async (owner: { uid: number; gid: number }) => {
    const nas = fakeNas({
      "filesystem.stat": (p: unknown[]) => {
        if (String(p[0]) === "/mnt/tank/docs") return { type: "DIRECTORY", ...owner };
        throw new Error("[ENOENT] no such file");
      },
      "auth.generate_token": "token-123",
    });
    const out = { status: 0, text: "" };
    const res = { writeHead: (s: number) => void (out.status = s), end: (b?: string) => void (out.text = b ?? "") };
    const req = Object.assign(Readable.from([Buffer.from("hello, world")]), { headers: { "content-length": "12" } });
    const url = new URL("http://console.local/api/files/upload?path=/mnt/tank/docs&name=note.txt");
    await handleFileRoutes({
      path: url.pathname,
      method: "POST",
      url,
      req: req as never,
      res: res as never,
      nas: nas as never,
      me: { role: "admin" } as never,
    });
    return { nas, out };
  };

  it("asks the NAS three things and starts no job when the folder is root's", async () => {
    const { nas, out } = await upload({ uid: 0, gid: 0 });
    expect(out.status).toBe(200);
    expect(nas.methods().sort()).toEqual(["auth.generate_token", "filesystem.stat", "filesystem.stat"]);
  });

  it("still hands the file to the folder's owner when that is somebody else", async () => {
    const { nas } = await upload({ uid: 3001, gid: 3001 });
    expect(nas.methods().filter((m) => m === "filesystem.chown")).toHaveLength(1);
    expect(paramsOf(nas, "filesystem.chown")?.[0]).toMatchObject({ path: "/mnt/tank/docs/note.txt", uid: 3001 });
    expect(nas.calls).toHaveLength(4);
  });
});

/* ------------------------------------------------------------- permissions */

describe("reading a folder's permissions", () => {
  it("names the user and the group a named entry is for", async () => {
    const perms = { READ: true, WRITE: false, EXECUTE: true };
    const nas = fakeNas({
      "filesystem.getacl": {
        acltype: "POSIX1E",
        uid: 0,
        gid: 0,
        trivial: false,
        acl: [
          { tag: "USER_OBJ", id: -1, who: null, perms, default: false },
          { tag: "USER", id: 3001, who: null, perms, default: false },
          { tag: "GROUP", id: 3005, who: null, perms, default: false },
          { tag: "USER", id: 4444, who: null, perms, default: false },
        ],
      },
      "filesystem.stat": { type: "DIRECTORY", mode: 0o40770, user: "root", group: "root" },
      "user.query": [{ uid: 3001, username: "ana", full_name: "Ana" }],
      "group.query": [{ gid: 3005, group: "family" }],
    });
    const { ctx, res } = ctxFor(nas, "GET", "/api/files/permissions?path=/mnt/tank/docs");
    await handleFileRoutes(ctx as never);
    const who = ((res.out.body?.entries ?? []) as Array<{ who: string | null }>).map((e) => e.who);
    // An id nobody on the list has stays a number and a null, not a guess.
    expect(who).toEqual([null, "ana", "family", null]);
  });
});

/* ------------------------------------------------------------------ search */

describe("the shortest search", () => {
  const search = async (q: string) => {
    const out = { status: 0 };
    const res = {
      writeHead: (s: number) => void (out.status = s),
      write: () => true,
      end: () => undefined,
      on: () => undefined,
    };
    const url = new URL(`http://console.local/api/files/search?root=/mnt/tank&q=${encodeURIComponent(q)}`);
    await handleFileRoutes({
      path: url.pathname,
      method: "GET",
      url,
      req: Readable.from([]) as never,
      res: res as never,
      nas: fakeNas() as never,
      me: { role: "admin" } as never,
    });
    return out.status;
  };

  it("refuses one plain letter and nothing at all", async () => {
    expect(await search("a")).toBe(400);
    expect(await search(" ")).toBe(400);
  });

  it("takes one character that is a word or a sign by itself", async () => {
    expect(await search("£")).toBe(200);
    expect(await search("中")).toBe(200);
    // One character, though a string stores it as two units.
    expect(await search("📷")).toBe(200);
  });
});

/* ---------------------------------------------------------------- datasets */

describe("an encrypted dataset", () => {
  const create = (body: Record<string, unknown>) => {
    const nas = fakeNas({
      "pool.dataset.create": {
        id: "tank/private",
        name: "tank/private",
        pool: "tank",
        type: "FILESYSTEM",
        encrypted: true,
        key_format: { value: "HEX" },
        used: { parsed: 98304 },
        mountpoint: "/mnt/tank/private",
        encryption_options: "not for the browser",
      },
    });
    const { ctx, res } = ctxFor(nas, "POST", "/api/datasets", { name: "tank/private", encrypt: true, ...body });
    return { nas, res, done: handleStorageRoutes(ctx as never) };
  };

  it("can be made with a key the NAS keeps, and asks for no passphrase then", async () => {
    const { nas, res, done } = create({ encryptWith: "key" });
    await done;
    expect(paramsOf(nas, "pool.dataset.create")?.[0]).toMatchObject({
      encryption: true,
      inherit_encryption: false,
      encryption_options: { generate_key: true, algorithm: "AES-256-GCM" },
    });
    // Answered with the row the list shows, not the NAS's whole record.
    expect(res.out.body).toMatchObject({ id: "tank/private", keyFormat: "HEX", used: 98304, locked: false });
    expect(res.out.body).not.toHaveProperty("encryption_options");
  });

  it("is still a passphrase when nothing else is said, and a short one is refused", async () => {
    await expect(create({ passphrase: "short" }).done).rejects.toThrow(/8 characters/);
    const { nas, done } = create({ passphrase: "long enough" });
    await done;
    expect(paramsOf(nas, "pool.dataset.create")?.[0]).toMatchObject({
      encryption_options: { generate_key: false, passphrase: "long enough" },
    });
    await expect(create({ encryptWith: "magic" }).done).rejects.toThrow(/passphrase or key/);
  });
});

describe("exporting a dataset's key", () => {
  const exportKey = (row: Record<string, unknown>) => {
    const nas = fakeNas({ "pool.dataset.query": [row], "pool.dataset.export_key": "abcdef" });
    const { ctx, res } = ctxFor(nas, "POST", "/api/datasets/export-key", { id: "tank/secret", confirm: "tank/secret" });
    return { nas, res, done: handleSafetyRoutes(ctx as never) };
  };

  it("is refused in a sentence for a passphrase, before the NAS is asked for one", async () => {
    const { nas, done } = exportKey({ id: "tank/secret", key_format: { value: "PASSPHRASE" } });
    await expect(done).rejects.toThrow(/locked with a passphrase, so there is no key to export/);
    expect(nas.methods()).not.toContain("pool.dataset.export_key");
  });

  it("points at the dataset that holds the key when this one only inherits it", async () => {
    const { nas, done } = exportKey({ id: "tank/secret", key_format: { value: "HEX" }, encryption_root: "tank" });
    await expect(done).rejects.toThrow(/Export the key of tank\./);
    expect(nas.methods()).not.toContain("pool.dataset.export_key");
  });

  it("hands over a key the NAS keeps", async () => {
    const { res, done } = exportKey({
      id: "tank/secret",
      key_format: { value: "HEX" },
      encryption_root: "tank/secret",
    });
    await done;
    expect(res.out.body).toEqual({ key: "abcdef" });
  });
});

/* --------------------------------------------------------------- snapshots */

describe("running a snapshot schedule by hand", () => {
  const run = async (task: Record<string, unknown>, written: Record<string, number>) => {
    const nas = fakeNas({
      "pool.snapshottask.query": [{ id: 1, dataset: "tank/docs", ...task }],
      "zfs.dataset.query": Object.entries(written).map(([id, parsed]) => ({ id, properties: { written: { parsed } } })),
    });
    const { ctx, res } = ctxFor(nas, "POST", "/api/snapshot-tasks/1/run");
    await handleSnapshotRoutes(ctx as never);
    return { nas, body: res.out.body };
  };

  it("says so when the schedule skips empty snapshots and nothing changed", async () => {
    const { nas, body } = await run({ allow_empty: false }, { "tank/docs": 0, "tank/docs2": 4096 });
    expect(body).toMatchObject({ ok: true, taken: false });
    expect(String(body?.message)).toMatch(/Nothing changed .* so no snapshot was taken/);
    expect(nas.methods()).toContain("pool.snapshottask.run");
  });

  it("does not say it when something was written, here or underneath", async () => {
    expect((await run({ allow_empty: false }, { "tank/docs": 8192 })).body).toEqual({ ok: true, taken: true });
    const nested = { "tank/docs": 0, "tank/docs/scans": 512 };
    expect((await run({ allow_empty: false, recursive: true }, nested)).body).toEqual({ ok: true, taken: true });
    expect((await run({ allow_empty: false, recursive: false }, nested)).body).toMatchObject({ taken: false });
  });

  it("does not look when empty snapshots are wanted, or guess when it cannot tell", async () => {
    const { nas, body } = await run({ allow_empty: true }, { "tank/docs": 0 });
    expect(body).toEqual({ ok: true, taken: true });
    expect(nas.methods()).not.toContain("zfs.dataset.query");
    expect((await run({ allow_empty: false }, {})).body).toEqual({ ok: true, taken: true });
  });
});

/* ------------------------------------------------------------------ shares */

describe("switching an SMB share to read-only and back", () => {
  const put = async (path: string, body: unknown, existing: Record<string, unknown>) => {
    const nas = fakeNas({
      "sharing.smb.query": [existing],
      "sharing.smb.update": (p: unknown[]) => ({ id: 1, name: "docs", path: "/mnt/tank/docs", ...(p[1] as object) }),
    });
    const { ctx, res } = ctxFor(nas, "PUT", path, body);
    await handleShareRoutes(ctx as never);
    return { patch: paramsOf(nas, "sharing.smb.update")?.[1], body: res.out.body };
  };

  it("puts back the preset it was taken off", async () => {
    const on = await put("/api/shares/smb/1", { readOnly: true }, { purpose: "DEFAULT_SHARE", ro: false });
    expect(on.patch).toEqual({ ro: true, purpose: "NO_PRESET" });
    const off = await put("/api/shares/smb/1", { readOnly: false }, { purpose: "NO_PRESET", ro: true });
    expect(off.patch).toEqual({ ro: false, purpose: "DEFAULT_SHARE" });
    // And the answer is the row the list shows.
    expect(off.body).toMatchObject({ id: 1, name: "docs", readOnly: false, purpose: "DEFAULT_SHARE" });
    expect(off.body).not.toHaveProperty("ro");
    // Once: the next time round there is nothing remembered to put back.
    const again = await put("/api/shares/smb/1", { readOnly: false }, { purpose: "NO_PRESET", ro: true });
    expect(again.patch).toEqual({ ro: false });
  });

  it("gives no preset to a share that never had one", async () => {
    const off = await put("/api/shares/smb/2", { readOnly: false }, { purpose: "NO_PRESET", ro: true });
    expect(off.patch).toEqual({ ro: false });
  });
});

describe("the list of shares", () => {
  const list = async (pools: unknown) => {
    const nas = fakeNas({
      "sharing.smb.query": [
        { id: 1, name: "docs", path: "/mnt/tank/docs", enabled: true, ro: false },
        { id: 2, name: "old", path: "/mnt/attic/old", enabled: false, ro: false },
      ],
      "sharing.nfs.query": [{ id: 3, path: "/mnt/attic/vm", enabled: false }],
      "system.info": { hostname: "nas" },
      "pool.query": pools,
    });
    const { ctx, res } = ctxFor(nas, "GET", "/api/shares");
    expect(await handleShareRoutes(ctx as never)).toBe(true);
    return res.out.body as { smb: Array<{ missingPool: string | null }>; nfs: Array<{ missingPool: string | null }> };
  };

  it("says which shares are on a pool that is not connected", async () => {
    const body = await list([{ name: "tank" }]);
    expect(body.smb.map((s) => s.missingPool)).toEqual([null, "attic"]);
    expect(body.nfs.map((s) => s.missingPool)).toEqual(["attic"]);
  });

  it("calls nothing missing when the pools could not be listed", async () => {
    const body = await list(() => {
      throw new Error("not answering");
    });
    expect(body.smb.map((s) => s.missingPool)).toEqual([null, null]);
  });
});

/* ---------------------------------------------- what a create answers with */

describe("what making something answers with", () => {
  it("is the snapshot row, for a snapshot", async () => {
    const nas = fakeNas({
      "zfs.snapshot.create": {
        name: "tank/docs@manual-1",
        dataset: "tank/docs",
        snapshot_name: "manual-1",
        pool: "tank",
        properties: { used: { parsed: 8192 }, creation: { parsed: { $date: 1787569084000 } } },
      },
    });
    const { ctx, res } = ctxFor(nas, "POST", "/api/snapshots", { dataset: "tank/docs", name: "manual-1" });
    await handleSnapshotRoutes(ctx as never);
    expect(res.out.body).toEqual({
      name: "tank/docs@manual-1",
      dataset: "tank/docs",
      snapshot: "manual-1",
      used: 8192,
      referenced: null,
      createdAt: 1787569084000,
      held: false,
    });
  });

  it("is the schedule row, for a snapshot schedule", async () => {
    const nas = fakeNas({
      "pool.snapshottask.create": (p: unknown[]) => ({
        id: 4,
        ...(p[0] as object),
        state: { state: "PENDING" },
        vmware_sync: false,
      }),
    });
    const { ctx, res } = ctxFor(nas, "POST", "/api/snapshot-tasks", { dataset: "tank/docs", allowEmpty: false });
    await handleSnapshotRoutes(ctx as never);
    expect(res.out.body).toMatchObject({
      id: 4,
      dataset: "tank/docs",
      allowEmpty: false,
      lifetimeUnit: "WEEK",
      state: "PENDING",
    });
    expect(res.out.body).not.toHaveProperty("naming_schema");
    expect(res.out.body).not.toHaveProperty("vmware_sync");
  });

  it("is the share row, for an SMB share", async () => {
    const nas = fakeNas({
      "sharing.smb.query": [],
      "sharing.smb.create": (p: unknown[]) => ({ id: 5, ...(p[0] as object), vuid: "x", auxsmbconf: "" }),
      "service.query": [{ state: "RUNNING" }],
    });
    const { ctx, res } = ctxFor(nas, "POST", "/api/shares/smb", { name: "docs", path: "/mnt/tank/docs" });
    await handleShareRoutes(ctx as never);
    expect(res.out.body?.share).toEqual({
      id: 5,
      name: "docs",
      path: "/mnt/tank/docs",
      enabled: true,
      comment: "",
      purpose: "DEFAULT_SHARE",
      timeMachine: false,
      readOnly: false,
      missingPool: null,
    });
  });

  it("is the copy's row, for a replication task", async () => {
    const nas = fakeNas({
      "replication.create": (p: unknown[]) => ({ id: 9, ...(p[0] as object), ssh_credentials: null, state: {} }),
    });
    const { ctx, res } = ctxFor(nas, "POST", "/api/safety/replication", { source: "tank/docs", target: "vault/docs" });
    await handleSafetyRoutes(ctx as never);
    expect(res.out.body).toMatchObject({
      id: 9,
      source: ["tank/docs"],
      target: "vault/docs",
      transport: "LOCAL",
      confirmName: "Copy tank/docs to vault/docs",
    });
    expect(res.out.body).not.toHaveProperty("ssh_credentials");
  });

  it("is the task's row and never the account's key, for a cloud task", async () => {
    const nas = fakeNas({
      "cloudsync.create": (p: unknown[]) => ({
        id: 3,
        ...(p[0] as object),
        credentials: { id: 1, name: "b2", provider: { type: "B2", account: "acct", key: "SECRET" } },
      }),
    });
    const body = { description: "Nightly", path: "/mnt/tank/docs", credential: 1, bucket: "backups" };
    const { ctx, res } = ctxFor(nas, "POST", "/api/safety/cloud", body);
    await handleSafetyRoutes(ctx as never);
    expect(res.out.body).toMatchObject({
      id: 3,
      provider: "B2",
      credential: "b2",
      bucket: "backups",
      direction: "PUSH",
    });
    expect(JSON.stringify(res.out.body)).not.toContain("SECRET");
  });
});

/* ------------------------------------------------------------------- cloud */

describe("a cloud task the provider will not have", () => {
  const create = (said: string) => {
    const nas = fakeNas({
      "cloudsync.create": () => {
        throw new Error(said);
      },
    });
    const body = { description: "Nightly", path: "/mnt/tank/docs", credential: 1, bucket: "backups" };
    return handleSafetyRoutes(ctxFor(nas, "POST", "/api/safety/cloud", body).ctx as never);
  };

  it("is said to be the account, with the provider's reason after it", async () => {
    await expect(
      create(
        "[EINVAL] cloud_sync_create.attributes.bucket: InvalidAccessKeyId: The AWS Access Key Id you provided does not exist in our records.",
      ),
    ).rejects.toThrow(/^The cloud account was refused: InvalidAccessKeyId: The AWS Access Key Id/);
  });

  it("is left as it came when it is about something else", async () => {
    await expect(create("[EINVAL] cloud_sync_create.path: The path must reside within a pool")).rejects.toThrow(
      /^\[EINVAL\] cloud_sync_create\.path/,
    );
  });
});

/* ----------------------------------------------------------------- network */

describe("the network routes", () => {
  it("answer the settings to a GET and to nothing else", async () => {
    const nas = fakeNas({
      "interface.query": [],
      "network.configuration.config": { hostname: "nas" },
      "interface.has_pending_changes": false,
      "interface.checkin_waiting": null,
    });
    const put = ctxFor(nas, "PUT", "/api/network", { name: "eno1" });
    expect(await handleNetworkRoutes(put.ctx as never)).toBe(false);
    expect(nas.calls).toHaveLength(0);
    const get = ctxFor(nas, "GET", "/api/network");
    expect(await handleNetworkRoutes(get.ctx as never)).toBe(true);
    expect(get.res.out.body).toMatchObject({ pendingChanges: false, global: { hostname: "nas" } });
  });

  it("will not apply when nothing is waiting, and starts no countdown", async () => {
    const nas = fakeNas({ "interface.has_pending_changes": false, "interface.checkin_waiting": null });
    await expect(handleNetworkRoutes(ctxFor(nas, "POST", "/api/network/commit", {}).ctx as never)).rejects.toThrow(
      /nothing to apply/,
    );
    expect(nas.methods()).not.toContain("interface.commit");
    const { ctx, res } = ctxFor(nas, "GET", "/api/network/checkin");
    await handleNetworkRoutes(ctx as never);
    expect(res.out.body).toMatchObject({ waiting: false });
  });

  it("applies what is waiting", async () => {
    const nas = fakeNas({ "interface.has_pending_changes": true });
    const { ctx, res } = ctxFor(nas, "POST", "/api/network/commit", { timeout: 60 });
    await handleNetworkRoutes(ctx as never);
    expect(paramsOf(nas, "interface.commit")?.[0]).toEqual({ rollback: true, checkin_timeout: 60 });
    expect(res.out.body).toMatchObject({ ok: true, checkinTimeout: 60 });
  });
});

/* -------------------------------------------------------------------- apps */

describe("updating an app", () => {
  const upgrade = (row: Record<string, unknown> | null) => {
    expectAppChange.mockClear();
    const nas = fakeNas({ "app.query": row ? [row] : [], "app.upgrade": 77 });
    const { ctx, res } = ctxFor(nas, "POST", "/api/apps/plex/upgrade");
    return { nas, res, done: handleAppRoutes(ctx as never) };
  };

  it("is refused when there is nothing newer, and the watcher is told nothing", async () => {
    const { nas, done } = upgrade({ name: "plex", upgrade_available: false, metadata: { title: "Plex" } });
    await expect(done).rejects.toThrow(/Plex is already up to date/);
    expect(nas.methods()).not.toContain("app.upgrade");
    expect(expectAppChange).not.toHaveBeenCalled();
    await expect(upgrade(null).done).rejects.toThrow(/no app called "plex"/);
  });

  it("starts the job when there is", async () => {
    const { res, done } = upgrade({ name: "plex", upgrade_available: true });
    await done;
    expect(res.out.body).toEqual({ jobId: 77 });
  });
});

/* ------------------------------------------------------------------- pools */

describe("a hot spare for a new pool", () => {
  const unused = [
    { name: "sdb", size: 1 },
    { name: "sdc", size: 1 },
    { name: "sdd", size: 1 },
    { name: "sde", size: 1, exported_zpool: "oldtank" },
  ];
  const ask = { name: "tank2", confirm: "tank2", disks: ["sdb", "sdc"] };

  it("is held to what a data drive is held to", () => {
    expect(checkPoolCreate({ ...ask, spares: ["sdd"] }, unused).spares).toEqual(["sdd"]);
    expect(() => checkPoolCreate({ ...ask, spares: ["sdc"] }, unused)).toThrow(/both a spare and/);
    expect(() => checkPoolCreate({ ...ask, spares: ["sdz"] }, unused)).toThrow(/not an unused drive/);
    expect(() => checkPoolCreate({ ...ask, spares: ["sdd", "sdd"] }, unused)).toThrow(/listed twice/);
    expect(() => checkPoolCreate({ ...ask, spares: ["sde"] }, unused)).toThrow(/not empty/);
    expect(checkPoolCreate({ ...ask, spares: ["sde"], overwrite: ["sde"] }, unused).spares).toEqual(["sde"]);
  });

  it("reaches the NAS as part of the pool, and is left out when there is none", async () => {
    const create = async (spares?: string[]) => {
      const nas = fakeNas({ "disk.details": { unused }, "pool.create": 5 });
      const { ctx } = ctxFor(nas, "POST", "/api/pools", { ...ask, layout: "MIRROR", spares });
      await handleStorageRoutes(ctx as never);
      return ((paramsOf(nas, "pool.create") ?? [])[0] as { topology: unknown }).topology;
    };
    expect(await create(["sdd"])).toEqual({ data: [{ type: "MIRROR", disks: ["sdb", "sdc"] }], spares: ["sdd"] });
    expect(await create()).toEqual({ data: [{ type: "MIRROR", disks: ["sdb", "sdc"] }] });
  });
});
