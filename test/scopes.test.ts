import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { inScope, leadsToScope, normaliseFolders, scopeOf, searchRoots, visibleEntries } from "../server/scopes.js";

/**
 * Folder scopes are the one thing standing between a viewer account made for
 * a family member and every file on the NAS, so the edges are tested as
 * edges: the sibling whose name starts the same, the path with ".." in it,
 * the symlink that points somewhere else.
 */

const ana = ["/mnt/tank/family/ana"];

describe("normaliseFolders", () => {
  it("takes nothing to mean no restriction", () => {
    expect(normaliseFolders(undefined)).toEqual([]);
    expect(normaliseFolders([])).toEqual([]);
  });
  it("tidies, de-duplicates and drops a folder already inside another", () =>
    expect(normaliseFolders([" /mnt/tank/a/ ", "/mnt/tank/a", "/mnt/tank/a/b", "/mnt/tank/x/../c"])).toEqual([
      "/mnt/tank/a",
      "/mnt/tank/c",
    ]));
  it("refuses anything outside /mnt, however it is spelled", () => {
    expect(() => normaliseFolders(["/etc"])).toThrow(/under \/mnt/);
    expect(() => normaliseFolders(["/mnt/../etc"])).toThrow(/under \/mnt/);
  });
  it("refuses /mnt itself rather than quietly meaning everything", () =>
    expect(() => normaliseFolders(["/mnt/"])).toThrow(/everything/));
  it("refuses control characters and things that are not lists", () => {
    expect(() => normaliseFolders(["/mnt/tank/a\u0015b"])).toThrow(/character/);
    expect(() => normaliseFolders("/mnt/tank")).toThrow(/list/);
  });
});

describe("scopeOf", () => {
  it("never confines an administrator, whatever is stored", () =>
    expect(scopeOf({ role: "admin", folders: ana })).toEqual([]));
  it("confines a viewer to their folders", () => expect(scopeOf({ role: "viewer", folders: ana })).toEqual(ana));
  it("leaves a viewer with no folders unconfined, as before", () => expect(scopeOf({ role: "viewer" })).toEqual([]));
});

describe("inScope", () => {
  it("allows the folder and what is inside it", () => {
    expect(inScope(ana, "/mnt/tank/family/ana")).toBe(true);
    expect(inScope(ana, "/mnt/tank/family/ana/photos/cat.jpg")).toBe(true);
  });
  it("refuses a sibling whose name merely starts the same", () =>
    expect(inScope(ana, "/mnt/tank/family/anabel/diary.txt")).toBe(false));
  it("refuses the way out through ..", () => expect(inScope(ana, "/mnt/tank/family/ana/../ben/taxes.pdf")).toBe(false));
  it("refuses the folders above it", () => expect(inScope(ana, "/mnt/tank/family")).toBe(false));
  it("allows everything when there is no scope", () => expect(inScope([], "/mnt/anything")).toBe(true));
});

describe("visibleEntries", () => {
  const entry = (path: string) => ({ path });
  it("shows only the way down while above the scope", () => {
    const listed = [entry("/mnt/tank/family"), entry("/mnt/tank/media"), entry("/mnt/tank/.recycle")];
    expect(visibleEntries(ana, "/mnt/tank", listed)).toEqual([entry("/mnt/tank/family")]);
    expect(leadsToScope(ana, "/mnt")).toBe(true);
  });
  it("shows everything inside the scope", () => {
    const listed = [entry("/mnt/tank/family/ana/a"), entry("/mnt/tank/family/ana/b")];
    expect(visibleEntries(ana, "/mnt/tank/family/ana", listed)).toEqual(listed);
  });
  it("refuses a folder that is neither", () =>
    expect(() => visibleEntries(ana, "/mnt/tank/media", [])).toThrow(/does not have access/));
});

describe("searchRoots", () => {
  it("narrows a search from above to the folders themselves", () =>
    expect(searchRoots(["/mnt/tank/family/ana", "/mnt/pool2/x"], "/mnt/tank")).toEqual(["/mnt/tank/family/ana"]));
  it("leaves a search inside a folder alone", () =>
    expect(searchRoots(ana, "/mnt/tank/family/ana/photos")).toEqual(["/mnt/tank/family/ana/photos"]));
  it("refuses a search somewhere else", () => expect(() => searchRoots(ana, "/mnt/tank/media")).toThrow());
});

describe("the file routes, for a scoped viewer", () => {
  let handleFileRoutes: typeof import("../server/routes/files.js").handleFileRoutes;
  const me = { role: "viewer" as const, folders: ana };

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "eznas-scopes-"));
    process.env.DATA_FILE = join(dir, "connections.json");
    process.env.SESSION_SECRET = "scopes-test-scopes-test";
    vi.resetModules();
    const store = await import("../server/store.js");
    store.add({ name: "test", url: "wss://127.0.0.1:1/api/current", apiKey: "1-x" });
    store.closeAll();
    ({ handleFileRoutes } = await import("../server/routes/files.js"));
  });

  function ask(path: string, query: string, call: (method: string, params: unknown[]) => unknown) {
    const url = new URL(`http://console${path}?${query}`);
    const calls: string[] = [];
    const out = { status: 0, body: "" };
    const res = {
      writeHead: (s: number) => void (out.status = s),
      end: (b?: string) => void (out.body = b ?? ""),
      write: () => true,
    };
    const nas = {
      call: async (method: string, params: unknown[] = []) => {
        calls.push(method);
        return call(method, params);
      },
    };
    const run = handleFileRoutes({
      path,
      method: "GET",
      url,
      req: { headers: {}, on: () => undefined } as never,
      res: res as never,
      nas: nas as never,
      me,
    });
    return { run, calls, out };
  }

  it("refuses another folder's file before asking the NAS anything", async () => {
    const { run, calls } = ask("/api/files/content", "path=/mnt/tank/family/ben/taxes.pdf", () => ({}));
    await expect(run).rejects.toMatchObject({ status: 403 });
    expect(calls).toEqual([]);
  });

  it("refuses a file in its own folder that is really a link to somewhere else", async () => {
    const { run } = ask("/api/files/download", "path=/mnt/tank/family/ana/link.pdf", (method) =>
      method === "filesystem.stat" ? { type: "FILE", size: 10, realpath: "/mnt/tank/family/ben/taxes.pdf" } : {},
    );
    await expect(run).rejects.toMatchObject({ status: 403 });
  });

  it("refuses to list a folder that is a link out of the scope", async () => {
    const { run, calls } = ask("/api/files", "path=/mnt/tank/family/ana/shortcut", (method) =>
      method === "filesystem.stat" ? { type: "DIRECTORY", realpath: "/mnt/tank/media" } : [],
    );
    await expect(run).rejects.toMatchObject({ status: 403 });
    expect(calls).not.toContain("filesystem.listdir");
  });

  it("lists only the way down from above the scope", async () => {
    const { run, out } = ask("/api/files", "path=/mnt/tank", (method) =>
      method === "filesystem.listdir"
        ? [
            { name: "family", path: "/mnt/tank/family", type: "DIRECTORY" },
            { name: "media", path: "/mnt/tank/media", type: "DIRECTORY" },
          ]
        : { source: "tank", total_bytes: 1, avail_bytes: 1 },
    );
    await run;
    expect(JSON.parse(out.body).entries.map((e: { name: string }) => e.name)).toEqual(["family"]);
  });

  it("refuses the permissions of a folder outside the scope", async () => {
    const { run, calls } = ask("/api/files/permissions", "path=/mnt/tank/media", () => ({}));
    await expect(run).rejects.toMatchObject({ status: 403 });
    expect(calls).toEqual([]);
  });

  it("refuses a search rooted outside the scope", async () => {
    const { run } = ask("/api/files/search", "root=/mnt/tank/media&q=tax", () => []);
    await expect(run).rejects.toMatchObject({ status: 403 });
  });
});
