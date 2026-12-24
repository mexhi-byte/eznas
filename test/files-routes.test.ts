import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The file routes end to end: a route, the command runner, a shell that
 * carries the command out, and the listing afterwards.
 *
 * The recycle bin shipped with a test that checked a string existed in the
 * page's source. The bin itself could not be opened: the row was shown in one
 * folder and asked about another. These walk the path a person walks — delete
 * something, open the bin where its row is, put it back — against the mock,
 * whose tree really changes.
 */

const dir = mkdtempSync(join(tmpdir(), "eznas-files-"));
process.env.DATA_FILE = join(dir, "connections.json");
process.env.ACCOUNTS_FILE = join(dir, "accounts.json");
process.env.SESSION_SECRET = "files-routes-test-files-routes-test";

const { startMock } = await import("../mock/truenas-mock.js");
const store = await import("../server/store.js");
const { handleFileRoutes } = await import("../server/routes/files.js");

type Ctx = Parameters<typeof handleFileRoutes>[0];
const admin = { role: "admin" as const };
const viewer = { role: "viewer" as const, folders: [] as string[] };

let mock: Awaited<ReturnType<typeof startMock>>;
let nas: Ctx["nas"];

beforeAll(async () => {
  mock = await startMock(0);
  const conn = store.add({ name: "mock", url: mock.url, apiKey: "1-mock", sudoPassword: "account-password" });
  nas = store.clientFor(conn);
  await nas.call("system.info");
});
afterAll(async () => {
  store.closeAll();
  await mock.close();
  rmSync(dir, { recursive: true, force: true });
});

async function ask<T = Record<string, unknown>>(
  me: Ctx["me"],
  method: string,
  path: string,
  body?: unknown,
  using: Ctx["nas"] = nas,
): Promise<{ status: number; body: T }> {
  const out = { status: 0, text: "" };
  const res = {
    writeHead: (s: number) => void (out.status = s),
    setHeader: () => undefined,
    write: (b: string) => void (out.text += b),
    end: (b?: string) => void (out.text += b ?? ""),
    on: () => undefined,
  };
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    headers: {} as Record<string, string>,
  });
  const url = new URL(`http://console.local${path}`);
  const handled = await handleFileRoutes({
    path: url.pathname,
    method,
    url,
    req: req as never,
    res: res as never,
    nas: using,
    me,
  });
  expect(handled).toBe(true);
  let parsed: unknown = out.text;
  try {
    parsed = JSON.parse(out.text);
  } catch {
    /* an event stream */
  }
  return { status: out.status, body: parsed as T };
}

interface Listing {
  entries: Array<{ name: string; path: string; kind: string }>;
}
interface Bin {
  bin: string | null;
  entries: Array<{ name: string; path: string; original: string }>;
}

describe("the recycle bin, the way a person uses it", () => {
  const folder = "/mnt/tank/family";
  const file = `${folder}/insurance.pdf`;

  it("deletes into the bin of the dataset the file is on", async () => {
    const r = await ask<{ binned: string[]; failed: unknown[] }>(admin, "POST", "/api/files/recycle", {
      paths: [file],
    });
    expect(r.body).toMatchObject({ binned: [file], failed: [] });
    const listing = await ask<Listing>(admin, "GET", `/api/files?path=${folder}`);
    expect(listing.body.entries.map((e) => e.name)).not.toContain("insurance.pdf");
    // The row the page turns into "Recycle bin", in the folder the page is showing.
    expect(listing.body.entries.find((e) => e.kind === "bin")?.path).toBe(`${folder}/.recycle`);
  });

  it("opens with the deleted file in it, asked about from the folder its row is in", async () => {
    const bin = await ask<Bin>(admin, "GET", `/api/files/recycle?path=${folder}`);
    expect(bin.body.bin).toBe(`${folder}/.recycle`);
    expect(bin.body.entries).toEqual([expect.objectContaining({ name: "insurance.pdf", original: file })]);
  });

  it("puts it back where it came from", async () => {
    const r = await ask(admin, "PUT", "/api/files/recycle", { path: `${folder}/.recycle/insurance.pdf` });
    expect(r.body).toMatchObject({ ok: true, path: file, movedAside: false });
    const bin = await ask<Bin>(admin, "GET", `/api/files/recycle?path=${folder}`);
    expect(bin.body.entries).toEqual([]);
    const listing = await ask<Listing>(admin, "GET", `/api/files?path=${folder}`);
    expect(listing.body.entries.map((e) => e.name)).toContain("insurance.pdf");
  });

  it("says where a restored file really went when its name has been taken", async () => {
    // Delete it, then let something else take the name: the other file, renamed.
    await ask(admin, "POST", "/api/files/recycle", { paths: [file] });
    await ask(admin, "POST", "/api/files/rename", { path: `${folder}/holiday-2025.jpg`, name: "insurance.pdf" });
    const r = await ask<{ path: string; movedAside: boolean }>(admin, "PUT", "/api/files/recycle", {
      path: `${folder}/.recycle/insurance.pdf`,
    });
    expect(r.body.movedAside).toBe(true);
    expect(r.body.path).toMatch(/^\/mnt\/tank\/family\/insurance \(restored \d{8}-\d+\)\.pdf$/);
    const names = (await ask<Listing>(admin, "GET", `/api/files?path=${folder}`)).body.entries.map((e) => e.name);
    expect(names).toContain("insurance.pdf");
    expect(names).toContain(r.body.path.split("/").pop());
  });

  it("empties only with the bin's name typed, and then is empty", async () => {
    await ask(admin, "POST", "/api/files/recycle", { paths: [file] });
    await expect(ask(admin, "DELETE", "/api/files/recycle", { path: folder, confirm: "yes" })).rejects.toThrow();
    const r = await ask(admin, "DELETE", "/api/files/recycle", { path: folder, confirm: `${folder}/.recycle` });
    expect(r.body).toEqual({ ok: true });
    expect((await ask<Bin>(admin, "GET", `/api/files/recycle?path=${folder}`)).body.entries).toEqual([]);
  });

  it("refuses to delete a dataset, and reports it per item", async () => {
    const r = await ask<{ binned: string[]; failed: Array<{ path: string; error: string }> }>(
      admin,
      "POST",
      "/api/files/recycle",
      { paths: ["/mnt/tank/media", "/mnt/tank/media/library-index.json"] },
    );
    expect(r.body.binned).toEqual(["/mnt/tank/media/library-index.json"]);
    expect(r.body.failed).toEqual([expect.objectContaining({ path: "/mnt/tank/media" })]);
    expect(r.body.failed[0]!.error).toMatch(/dataset/);
  });
});

describe("moving", () => {
  it("moves several items in one go and says which could not be", async () => {
    const r = await ask<{ moved: string[]; failed: Array<{ path: string; error: string }> }>(
      admin,
      "POST",
      "/api/files/move",
      {
        from: ["/mnt/tank/backups/laptop-anna", "/mnt/tank/backups/nothing-here", "/mnt/tank/backups"],
        to: "/mnt/tank/backups/phone-ben",
      },
    );
    expect(r.body.moved).toEqual(["/mnt/tank/backups/laptop-anna"]);
    expect(r.body.failed.map((f) => f.path).sort()).toEqual(["/mnt/tank/backups", "/mnt/tank/backups/nothing-here"]);
    const inside = await ask<Listing>(admin, "GET", "/api/files?path=/mnt/tank/backups/phone-ben");
    expect(inside.body.entries.map((e) => e.name)).toEqual(["laptop-anna"]);
  });

  it("will not take more items than it says it will", async () => {
    const from = Array.from({ length: 1001 }, (_, i) => `/mnt/tank/backups/f${i}`);
    await expect(ask(admin, "POST", "/api/files/move", { from, to: "/mnt/tank/media" })).rejects.toThrow(/1001 items/);
  });
});

/* ------------------------------------------------ what a viewer is refused */

/** A NAS that answers from a table, for paths the mock's tree does not have. */
function fakeNas(answers: Record<string, (params: unknown[]) => unknown>): { nas: Ctx["nas"]; calls: string[] } {
  const calls: string[] = [];
  const call = async (method: string, params: unknown[] = []) => {
    calls.push(`${method} ${String(params[0] ?? "")}`);
    const answer = answers[method];
    if (!answer) throw new Error(`unexpected ${method}`);
    return answer(params);
  };
  return { nas: { call } as never, calls };
}

const file = (realpath: string) => ({ type: "FILE", size: 10, realpath });
const names = (...list: string[]) => list.map((name) => ({ name, path: `/x/${name}`, type: "FILE" }));

describe("what no viewer is served, with or without a folder scope", () => {
  it("refuses the console's own files by name before asking the NAS", async () => {
    for (const name of [
      "eznas.env",
      "accounts.json",
      "connections.json",
      "connections.json.key",
      "settings.json",
      "events.json",
      "accounts.json.unreadable-1765500000000",
      "connections.json.bak",
      "audit.jsonl",
    ]) {
      const { nas: n, calls } = fakeNas({});
      const path = `/api/files/download?path=${encodeURIComponent(`/mnt/tank/eznas/data/${name}`)}`;
      await expect(ask(viewer, "GET", path, undefined, n)).rejects.toMatchObject({ status: 403 });
      expect(calls).toEqual([]);
    }
  });

  it("refuses the apps' folder: listing, file, permissions and search", async () => {
    const { nas: n, calls } = fakeNas({});
    const inside = encodeURIComponent("/mnt/.ix-apps/app_configs/nextcloud/versions/1.0/user_config.yaml");
    await expect(ask(viewer, "GET", `/api/files?path=/mnt/.ix-apps`, undefined, n)).rejects.toMatchObject({
      status: 403,
    });
    await expect(ask(viewer, "GET", `/api/files/content?path=${inside}`, undefined, n)).rejects.toMatchObject({
      status: 403,
    });
    await expect(ask(viewer, "GET", `/api/files/permissions?path=/mnt/.ix-apps`, undefined, n)).rejects.toMatchObject({
      status: 403,
    });
    await expect(ask(viewer, "GET", `/api/files/search?root=/mnt/.ix-apps&q=pass`, undefined, n)).rejects.toMatchObject(
      {
        status: 403,
      },
    );
    expect(calls).toEqual([]);
  });

  it("refuses a harmless-looking name that is really a link to one of them", async () => {
    const { nas: n } = fakeNas({ "filesystem.stat": () => file("/mnt/tank/eznas/data/connections.json.key") });
    await expect(
      ask(viewer, "GET", "/api/files/download?path=/mnt/tank/family/notes.txt", undefined, n),
    ).rejects.toMatchObject({ status: 403 });
    const apps = fakeNas({ "filesystem.stat": () => ({ type: "DIRECTORY", realpath: "/mnt/.ix-apps/app_configs" }) });
    await expect(
      ask(viewer, "GET", "/api/files?path=/mnt/tank/family/shortcut", undefined, apps.nas),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("refuses any file kept in the console's data folder, whatever it is called", async () => {
    const { nas: n } = fakeNas({
      "filesystem.stat": () => file("/mnt/tank/console/data/copy-of-key.txt"),
      "filesystem.listdir": () => names("copy-of-key.txt", "connections.json.key", "accounts.json"),
    });
    await expect(
      ask(viewer, "GET", "/api/files/download?path=/mnt/tank/console/data/copy-of-key.txt", undefined, n),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("refuses to list the data folder, and leaves the install folder out of its parent's listing", async () => {
    const data = fakeNas({
      "filesystem.stat": (p) => ({ type: "DIRECTORY", realpath: p[0] }),
      "filesystem.listdir": () => names("accounts.json", "connections.json", "cache"),
      "filesystem.statfs": () => ({ source: "tank", total_bytes: 1, avail_bytes: 1 }),
    });
    await expect(ask(viewer, "GET", "/api/files?path=/mnt/tank/elsewhere", undefined, data.nas)).rejects.toMatchObject({
      status: 403,
    });

    const pool = fakeNas({
      "filesystem.stat": (p) => ({ type: "DIRECTORY", realpath: p[0] }),
      "filesystem.listdir": (p) =>
        p[0] === "/mnt/tank"
          ? [
              { name: "eznas", path: "/mnt/tank/eznas", type: "DIRECTORY" },
              { name: "family", path: "/mnt/tank/family", type: "DIRECTORY" },
            ]
          : [
              { name: "data", path: "/mnt/tank/eznas/data", type: "DIRECTORY" },
              { name: "eznas.env", path: "/mnt/tank/eznas/eznas.env", type: "FILE" },
            ],
      "filesystem.statfs": () => ({ source: "tank", total_bytes: 1, avail_bytes: 1 }),
    });
    const seen = await ask<Listing>(viewer, "GET", "/api/files?path=/mnt/tank", undefined, pool.nas);
    expect(seen.body.entries.map((e) => e.name)).toEqual(["family"]);
    // An administrator is shown it: they can download the same things as a backup.
    const all = await ask<Listing>(admin, "GET", "/api/files?path=/mnt/tank", undefined, pool.nas);
    expect(all.body.entries.map((e) => e.name)).toEqual(["eznas", "family"]);
  });

  it("refuses everything under the folder the installer says the console is in", async () => {
    process.env.EZNAS_HOST_DIR = "/mnt/tank/apps/console";
    try {
      const { nas: n, calls } = fakeNas({});
      await expect(
        ask(viewer, "GET", "/api/files?path=/mnt/tank/apps/console/src", undefined, n),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        ask(viewer, "GET", "/api/files/download?path=/mnt/tank/apps/console/anything.txt", undefined, n),
      ).rejects.toMatchObject({ status: 403 });
      expect(calls).toEqual([]);
    } finally {
      delete process.env.EZNAS_HOST_DIR;
    }
  });

  it("still serves a viewer an ordinary file", async () => {
    const { nas: n, calls } = fakeNas({
      "filesystem.stat": () => file("/mnt/tank/family/notes.txt"),
      "filesystem.listdir": () => names("notes.txt", "photo.jpg"),
      // Past every check: this is the transfer starting.
      "core.download": () => {
        throw new Error("reached the transfer");
      },
    });
    await expect(
      ask(viewer, "GET", "/api/files/download?path=/mnt/tank/family/notes.txt", undefined, n),
    ).rejects.toThrow(/reached the transfer/);
    expect(calls.some((c) => c.startsWith("core.download"))).toBe(true);
  });

  it("does not tell a viewer about a move or delete in progress, or the preview cache", async () => {
    await expect(ask(viewer, "GET", "/api/files/ops?id=x")).rejects.toMatchObject({ status: 403 });
    await expect(ask(viewer, "GET", "/api/files/cache")).rejects.toMatchObject({ status: 403 });
  });
});

describe("a scoped viewer's search and permissions follow where a folder really is", () => {
  const scoped = { role: "viewer" as const, folders: ["/mnt/tank/family/ana"] };

  it("refuses to search from a link that leads out of the scope, trailing slash or not", async () => {
    const { nas: n } = fakeNas({ "filesystem.stat": () => ({ type: "DIRECTORY", realpath: "/mnt/tank/media" }) });
    for (const root of ["/mnt/tank/family/ana/link", "/mnt/tank/family/ana/link/"]) {
      await expect(
        ask(scoped, "GET", `/api/files/search?root=${encodeURIComponent(root)}&q=film`, undefined, n),
      ).rejects.toMatchObject({ status: 403 });
    }
  });

  it("refuses the permissions of a link's target outside the scope", async () => {
    const { nas: n, calls } = fakeNas({
      "filesystem.stat": () => ({ type: "DIRECTORY", realpath: "/mnt/tank/family/ben" }),
    });
    await expect(
      ask(scoped, "GET", "/api/files/permissions?path=/mnt/tank/family/ana/link", undefined, n),
    ).rejects.toMatchObject({ status: 403 });
    expect(calls.some((c) => c.startsWith("filesystem.getacl"))).toBe(false);
  });
});

describe("uploading over something", () => {
  it("is refused unless it was asked for", async () => {
    const { nas: n } = fakeNas({
      "filesystem.stat": (p) =>
        String(p[0]).endsWith("report.pdf") ? file(String(p[0])) : { type: "DIRECTORY", uid: 3001, gid: 3001 },
    });
    const out = { status: 0, text: "" };
    const res = { writeHead: (s: number) => void (out.status = s), end: (b?: string) => void (out.text = b ?? "") };
    const req = Object.assign(Readable.from([Buffer.from("hello")]), { headers: { "content-length": "5" } });
    const url = new URL("http://console.local/api/files/upload?path=/mnt/tank/family&name=report.pdf");
    await handleFileRoutes({
      path: url.pathname,
      method: "POST",
      url,
      req: req as never,
      res: res as never,
      nas: n,
      me: admin,
    });
    expect(out.status).toBe(409);
    expect(JSON.parse(out.text)).toMatchObject({ exists: true });
  });
});
