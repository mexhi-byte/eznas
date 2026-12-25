import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

/**
 * A session cookie is signed, not stored, so nothing can be deleted when a
 * password changes. The epoch is what makes the old cookie stop working.
 */
describe("sessions and the accounts file", () => {
  let accounts: typeof import("../server/accounts.js");
  let auth: typeof import("../server/auth.js");
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "eznas-epoch-"));
    process.env.DATA_FILE = join(dir, "connections.json");
    process.env.ACCOUNTS_FILE = join(dir, "accounts.json");
    process.env.SESSION_SECRET = "epoch-test-epoch-test";
    process.env.UI_PASSWORD = "first-password";
    vi.resetModules();
    accounts = await import("../server/accounts.js");
    auth = await import("../server/auth.js");
    accounts.init();
  });

  it("ends every session when the password changes", () => {
    const admin = accounts.all()[0];
    const before = auth.read(auth.issue(admin.id, accounts.epochOf(admin)));
    expect(accounts.forSession(before)?.id).toBe(admin.id);

    accounts.update(admin.id, { password: "second-password" });
    expect(accounts.forSession(before)).toBeUndefined();

    const after = auth.read(auth.issue(admin.id, accounts.epochOf(admin)));
    expect(accounts.forSession(after)?.id).toBe(admin.id);
  });

  it("ends them when an administrator is made a viewer", () => {
    const second = accounts.create({ username: "second", password: "long-enough", role: "admin" });
    const session = auth.read(auth.issue(second.id, accounts.epochOf(second)));
    accounts.update(second.id, { role: "viewer" });
    expect(accounts.forSession(session)).toBeUndefined();
  });

  it("still honours a cookie issued before epochs existed", () => {
    const viewer = accounts.create({ username: "old-cookie", password: "long-enough", role: "viewer" });
    expect(accounts.forSession({ accountId: viewer.id, epoch: 0 })?.id).toBe(viewer.id);
  });

  it("keeps folders on the account and reports them", () => {
    const ana = accounts.create({
      username: "ana",
      password: "long-enough",
      role: "viewer",
      folders: ["/mnt/tank/family/ana"],
    });
    expect(accounts.publicView(ana).folders).toEqual(["/mnt/tank/family/ana"]);
    expect(JSON.parse(readFileSync(process.env.ACCOUNTS_FILE!, "utf8")).at(-1).folders).toEqual([
      "/mnt/tank/family/ana",
    ]);
  });

  it("leaves no temporary file behind after a save", () =>
    expect(readdirSync(dir).filter((f) => f.includes(".tmp-"))).toEqual([]));

  it("keeps an unreadable accounts file instead of writing a new admin over it", async () => {
    writeFileSync(process.env.ACCOUNTS_FILE!, '[{"id": "cut off mid-wri');
    vi.resetModules();
    const fresh = await import("../server/accounts.js");
    fresh.init();
    const kept = readdirSync(dir).find((f) => f.startsWith("accounts.json.unreadable-"));
    expect(kept).toBeDefined();
    expect(readFileSync(join(dir, kept!), "utf8")).toContain("cut off mid-wri");
  });
});
