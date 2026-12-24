import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { appNameOf, handleAppRoutes } from "../server/routes/apps.js";
import { handleSystemRoutes } from "../server/routes/system.js";
import { safePortals } from "../server/app-links.js";
import { ctxFor, fakeNas } from "./nasroutes-harness.js";

describe("app actions", () => {
  const act = async (action: string, answers = {}) => {
    const nas = fakeNas({ "app.start": 11, "app.stop": 12, ...answers });
    const { ctx, res } = ctxFor(nas, "POST", `/api/apps/plex/${action}`);
    await handleAppRoutes(ctx);
    return { nas, body: res.out.body };
  };

  it("answers start and stop with the job, so a failure can be shown", async () => {
    expect((await act("start")).body).toEqual({ ok: true, jobId: 11 });
    expect((await act("stop")).body).toEqual({ ok: true, jobId: 12 });
  });

  it("restarts by stopping and starting, not by redeploying", async () => {
    const { nas, body } = await act("restart");
    expect(nas.methods().filter((m) => m.startsWith("app."))).toEqual(["app.stop", "app.start"]);
    expect(nas.methods()).not.toContain("app.redeploy");
    expect(body).toEqual({ ok: true, jobId: 11 });
  });

  it("still works against a NAS where these are not jobs", async () => {
    expect((await act("start", { "app.start": null })).body).toEqual({ ok: true, jobId: null });
  });
});

describe("app names from the URL", () => {
  it("are decoded", () => expect(appNameOf("my%2Dapp")).toBe("my-app"));
  it("are held to what a name can be", () => {
    for (const bad of ["..%2F..", "a%20b", "%E0%A4%A", "-x", ""])
      expect(() => appNameOf(bad)).toThrow(/not an app name/);
  });
});

describe("portals", () => {
  it("keeps web addresses and drops the rest", () => {
    expect(
      safePortals({
        "Web UI": "http://nas.lan:8080/",
        admin: "https://nas.lan/admin",
        evil: "javascript:alert(1)",
        data: "data:text/html,x",
        junk: 5,
        rel: "/relative",
      }),
    ).toEqual({ "Web UI": "http://nas.lan:8080/", admin: "https://nas.lan/admin" });
  });
  it("survives there being none", () => expect(safePortals(null)).toEqual({}));
});

describe("the catalog", () => {
  const rows = Array.from({ length: 300 }, (_, i) => ({ name: `app${i}`, title: `App ${i}`, categories: [] }));
  const list = async (query: string) => {
    const nas = fakeNas({ "app.available": rows, "app.categories": [] });
    const { ctx, res } = ctxFor(nas, "GET", `/api/catalog${query}`);
    await handleAppRoutes(ctx);
    return res.out.body as { total: number; offset: number; apps: unknown[] };
  };

  it("says how many there are as well as how many it sent", async () => {
    const page = await list("");
    expect(page.total).toBe(300);
    expect(page.apps).toHaveLength(120);
  });

  it("gives the rest when asked", async () => {
    expect((await list("?limit=240")).apps).toHaveLength(240);
    const tail = await list("?offset=240");
    expect(tail.apps).toHaveLength(60);
    expect(tail.offset).toBe(240);
  });
});

describe("the source", () => {
  it("has no NUL byte in it, so grep and diff treat it as text", () => {
    expect(readFileSync("server/routes/apps.ts").includes(0)).toBe(false);
  });
});

describe("installing a TrueNAS update", () => {
  const apply = (body: unknown, offer: unknown = { status: "AVAILABLE", version: "25.04.3" }) => {
    const nas = fakeNas({ "update.check_available": offer, "update.update": 90 });
    const { ctx, res } = ctxFor(nas, "POST", "/api/update/apply", body);
    return { nas, res, done: handleSystemRoutes(ctx) };
  };

  it("is not confirmed by a request agreeing with itself", async () => {
    const { nas, done } = apply({ version: "anything", confirm: "anything" });
    await expect(done).rejects.toThrow(/25\.04\.3/);
    expect(nas.methods()).not.toContain("update.update");
  });

  it("is confirmed by the version the NAS is offering", async () => {
    const { nas, res, done } = apply({ confirm: "25.04.3" });
    await done;
    expect(res.out.body).toEqual({ jobId: 90, version: "25.04.3", reboot: true });
    expect(nas.calls.find((c) => c.method === "update.update")!.params).toEqual([{ reboot: true }]);
  });

  it("installs without restarting only when told to", async () => {
    const { nas, done } = apply({ confirm: "25.04.3", reboot: false });
    await done;
    expect(nas.calls.find((c) => c.method === "update.update")!.params).toEqual([{ reboot: false }]);
  });

  it("refuses when nothing is on offer", async () => {
    const { nas, done } = apply({ confirm: "25.04.3" }, { status: "UNAVAILABLE" });
    await expect(done).rejects.toThrow(/not offering/);
    expect(nas.methods()).not.toContain("update.update");
  });
});
