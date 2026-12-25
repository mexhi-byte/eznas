import { describe, expect, it, vi } from "vitest";

/**
 * The ends the repair left loose, each tied here.
 *
 * A recursive permissions change from the Files page went straight to the
 * NAS: the guard existed and the share dialog used it, the permissions route
 * did not. And a plain Stop was reported ten minutes later as an app that
 * had not come back, which it was never meant to.
 */

const expectAppChange = vi.fn();
vi.mock("../server/monitors.js", () => ({ expectAppChange }));
vi.mock("../server/store.js", async (orig) => ({
  ...(await orig<typeof import("../server/store.js")>()),
  get: () => ({ id: "nas-a", name: "a" }),
}));

const { handleAppRoutes } = await import("../server/routes/apps.js");
const { handleFileRoutes } = await import("../server/routes/files.js");
const { ctxFor, fakeNas } = await import("./nasroutes-harness.js");

describe("a recursive permissions change from Files", () => {
  const put = async (body: Record<string, unknown>) => {
    const nas = fakeNas({ "filesystem.getacl": { acltype: "NFS4" } });
    const { ctx } = ctxFor(nas, "PUT", "/api/files/permissions", body);
    const error = await handleFileRoutes({ ...ctx, me: { role: "admin" } } as never).then(
      () => null,
      (e: Error) => e.message,
    );
    return { nas, error };
  };

  it("is refused before the NAS is asked anything, unless the folder is typed back", async () => {
    const { nas, error } = await put({ path: "/mnt/tank/media", recursive: true });
    expect(error).toMatch(/confirmRecursive/);
    expect(nas.calls).toHaveLength(0);
  });

  it("needs saying twice at the top of a pool", async () => {
    const { nas, error } = await put({ path: "/mnt/tank", recursive: true, confirmRecursive: "/mnt/tank" });
    expect(error).toMatch(/top of a pool/);
    expect(nas.calls).toHaveLength(0);
  });

  it("goes on to the NAS once confirmed, and when it is not recursive at all", async () => {
    const confirmed = await put({ path: "/mnt/tank/media", recursive: true, confirmRecursive: "/mnt/tank/media" });
    expect(confirmed.nas.methods()).toContain("filesystem.getacl");
    const plain = await put({ path: "/mnt/tank/media" });
    expect(plain.nas.methods()).toContain("filesystem.getacl");
  });
});

describe("stopping an app from the console", () => {
  const act = async (action: string) => {
    expectAppChange.mockClear();
    const { ctx } = ctxFor(
      fakeNas({ "app.start": 11, "app.stop": 12, "app.query": [{ name: "plex", upgrade_available: true }] }),
      "POST",
      `/api/apps/plex/${action}`,
    );
    await handleAppRoutes(ctx);
    return expectAppChange.mock.calls[0];
  };

  it("tells the watcher the app is meant to stay stopped", async () => {
    const call = await act("stop");
    expect(call?.[0]).toBe("nas-a");
    expect(call?.[1]).toBe("plex");
    expect(call?.[3]).toBe(true);
  });

  it("expects a restarted or updated app back", async () => {
    expect((await act("restart"))?.[3]).toBe(false);
    expect((await act("upgrade"))?.[3]).toBe(false);
  });
});
