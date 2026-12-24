import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

/** A console that keeps its own key file — the default install. */

const dir = mkdtempSync(join(tmpdir(), "eznas-rekey-"));
const FILE = join(dir, "connections.json");
const SETTINGS = join(dir, "settings.json");
Object.assign(process.env, { DATA_DIR: dir });
delete process.env.SESSION_SECRET;
delete process.env.DATA_FILE;
delete process.env.EZNAS_KEY_FILE;

vi.spyOn(console, "log").mockImplementation(() => {});
vi.spyOn(console, "error").mockImplementation(() => {});

const store = await import("../server/store.js");
const vault = await import("../server/vault.js");
const paths = await import("../server/paths.js");
store.init();

describe("the key file the console makes for itself", () => {
  it("is readable by its owner only", () => {
    expect(statSync(`${FILE}.key`).mode & 0o777).toBe(0o600);
    expect(store.keyProblem()).toBeNull();
    expect(store.secretSource()).toBe("generated");
  });
});

describe("a new encryption key", () => {
  it("re-seals everything, replaces the key file, and leaves no spare copies", () => {
    const conn = store.add({
      name: "attic",
      url: "wss://10.0.0.2/api/current",
      apiKey: "1-attic-key",
      sudoPassword: "pw",
    });
    writeFileSync(
      SETTINGS,
      JSON.stringify({ smtp: { host: "mail", passwordEnc: store.encrypt("mail-password", "smtp:password") } }),
    );
    const oldKey = readFileSync(`${FILE}.key`, "utf8").trim();

    const done = store.rekey([FILE, SETTINGS, join(dir, "accounts.json")]);
    expect(done).toEqual({ files: 2, values: 3 });

    const newKey = readFileSync(`${FILE}.key`, "utf8").trim();
    expect(newKey).not.toBe(oldKey);
    expect(existsSync(`${FILE}.key.next`)).toBe(false);
    expect(existsSync(`${FILE}.key.bak`)).toBe(false);

    const saved = JSON.parse(readFileSync(FILE, "utf8"))[0];
    expect(vault.open(saved.apiKeyEnc, newKey, `conn:${conn.id}:apiKey`)).toBe("1-attic-key");
    expect(vault.open(saved.sudoEnc, newKey, `conn:${conn.id}:sudo`)).toBe("pw");
    expect(() => vault.open(saved.apiKeyEnc, oldKey)).toThrow();
    const mail = JSON.parse(readFileSync(SETTINGS, "utf8")).smtp.passwordEnc;
    expect(vault.open(mail, newKey, "smtp:password")).toBe("mail-password");
  });

  it("stops this process writing its stale copy back over the result", () => {
    const before = readFileSync(FILE, "utf8");
    store.update(store.all()[0].id, { name: "renamed after re-key" });
    expect(readFileSync(FILE, "utf8")).toBe(before);
    paths.thawStateForTests();
  });
});
