import { describe, expect, it } from "vitest";
import { handleSafetyRoutes } from "../server/routes/safety.js";
import { ctxFor, fakeNas } from "./nasroutes-harness.js";

const scrub = { id: 1, pool: 1, pool_name: "tank", schedule: {} };
const smart = { id: 1, type: "SHORT", desc: "Weekly short self-test", schedule: {} };
const push = { id: 1, description: "Photos to B2", path: "/mnt/tank/photos", direction: "PUSH", transfer_mode: "COPY" };
const pull = {
  id: 2,
  description: "Restore photos",
  path: "/mnt/tank/photos",
  direction: "PULL",
  transfer_mode: "SYNC",
};
const repl = { id: 1, name: "Copy tank/family to fast/copies" };

const nasWith = () =>
  fakeNas({
    "pool.query": [{ id: 1, name: "tank" }],
    "pool.scrub.query": [scrub],
    "smart.test.query": [smart],
    "cloudsync.query": [push, pull],
    "replication.query": [repl],
    "cloudsync.sync": 77,
    "cloudsync.create": 9,
  });

const run = async (method: string, path: string, body?: unknown) => {
  const nas = nasWith();
  const { ctx, res } = ctxFor(nas, method, path, body);
  return { nas, res, done: handleSafetyRoutes(ctx) };
};

describe("removing a schedule", () => {
  const cases: Array<[string, string, string, string]> = [
    ["scrub", "/api/safety/scrubs/1", "pool.scrub.delete", "tank"],
    ["self-test", "/api/safety/smart-tests/1", "smart.test.delete", "Weekly short self-test"],
    ["cloud task", "/api/safety/cloud/1", "cloudsync.delete", "Photos to B2"],
    ["replication", "/api/safety/replication/1", "replication.delete", "Copy tank/family to fast/copies"],
  ];

  for (const [what, path, del, name] of cases) {
    it(`refuses a ${what} with no name typed back, and deletes nothing`, async () => {
      const { nas, done } = await run("DELETE", path);
      await expect(done).rejects.toThrow(/confirm/i);
      expect(nas.methods()).not.toContain(del);
    });

    it(`refuses a ${what} confirmed with the wrong name`, async () => {
      const { nas, done } = await run("DELETE", path, { confirm: "something else" });
      await expect(done).rejects.toThrow(/confirm/i);
      expect(nas.methods()).not.toContain(del);
    });

    it(`removes a ${what} when the name the NAS holds is typed back`, async () => {
      const { nas, done } = await run("DELETE", path, { confirm: name });
      await expect(done).resolves.toBe(true);
      expect(nas.methods()).toContain(del);
    });
  }

  it("says so when the schedule is already gone", async () => {
    const { done } = await run("DELETE", "/api/safety/scrubs/99", { confirm: "tank" });
    await expect(done).rejects.toThrow(/not there/i);
  });
});

describe("running a cloud task", () => {
  it("runs a plain backup on a click", async () => {
    const { res, done } = await run("POST", "/api/safety/cloud/1/run");
    await done;
    expect(res.out.body).toEqual({ jobId: 77 });
  });

  it("will not run a pull-and-sync without its name typed back", async () => {
    const { nas, done } = await run("POST", "/api/safety/cloud/2/run");
    await expect(done).rejects.toThrow(/confirm/i);
    expect(nas.methods()).not.toContain("cloudsync.sync");
  });

  it("runs it once confirmed", async () => {
    const { nas, done } = await run("POST", "/api/safety/cloud/2/run", { confirm: "Restore photos" });
    await done;
    expect(nas.methods()).toContain("cloudsync.sync");
  });
});

describe("creating a cloud task", () => {
  const base = { description: "Photos", path: "/mnt/tank/photos", credential: 1, bucket: "b" };

  it("creates a push-and-copy with no ceremony", async () => {
    const { nas, done } = await run("POST", "/api/safety/cloud", base);
    await done;
    const made = nas.calls.find((c) => c.method === "cloudsync.create")!.params[0] as Record<string, unknown>;
    expect(made.direction).toBe("PUSH");
    expect(made.transfer_mode).toBe("COPY");
  });

  it("keeps the path under /mnt", async () => {
    for (const path of ["/etc", "/mnt/../etc", "/mnt"]) {
      const { nas, done } = await run("POST", "/api/safety/cloud", { ...base, path });
      await expect(done).rejects.toThrow();
      expect(nas.methods()).not.toContain("cloudsync.create");
    }
  });

  it("refuses a pull, and a sync, unless the folder is typed back", async () => {
    for (const extra of [
      { direction: "PULL" },
      { transferMode: "SYNC" },
      { direction: "PULL", transferMode: "SYNC" },
    ]) {
      const { nas, done } = await run("POST", "/api/safety/cloud", { ...base, ...extra });
      await expect(done).rejects.toThrow(/confirm/i);
      expect(nas.methods()).not.toContain("cloudsync.create");
    }
    const { nas, done } = await run("POST", "/api/safety/cloud", {
      ...base,
      direction: "PULL",
      transferMode: "SYNC",
      confirm: "/mnt/tank/photos",
    });
    await done;
    expect(nas.methods()).toContain("cloudsync.create");
  });

  it("refuses a task with no account chosen", async () => {
    const { done } = await run("POST", "/api/safety/cloud", { ...base, credential: 0 });
    await expect(done).rejects.toThrow(/account/i);
  });
});

describe("what the page is told", () => {
  it("names each task's direction, mode and the name to type", async () => {
    const { res, done } = await run("GET", "/api/safety");
    await done;
    const body = res.out.body as { cloud: Array<Record<string, unknown>>; scrubs: Array<Record<string, unknown>> };
    expect(body.cloud[1]).toMatchObject({ direction: "PULL", transferMode: "SYNC", confirmName: "Restore photos" });
    expect(body.scrubs[0].confirmName).toBe("tank");
  });
});
