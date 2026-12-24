import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The console's own state files: what happens when one cannot be read, and
 * what a restore will and will not write.
 */

const dir = mkdtempSync(join(tmpdir(), "eznas-state-"));
Object.assign(process.env, { DATA_DIR: dir, SESSION_SECRET: "this-console-secret", UI_PASSWORD: "first-password-1" });
delete process.env.TRUENAS_URL;

const paths = await import("../server/paths.js");
const store = await import("../server/store.js");
const settings = await import("../server/settings.js");
const accounts = await import("../server/accounts.js");
const { planRestore } = await import("../server/routes/console.js");
const { keyFrom } = await import("../server/secret.js");
const { createCipheriv, randomBytes } = await import("node:crypto");

const kept = (name: string) => readdirSync(dir).filter((f) => f.startsWith(`${name}.unreadable-`));

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  paths.thawStateForTests();
});

/** Encrypt the way a console with a different secret would have. */
function encryptedBy(secret: string, plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyFrom(secret), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return [iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(".");
}

describe("a state file that cannot be read", () => {
  it("is kept aside instead of being written over — servers", () => {
    writeFileSync(join(dir, "connections.json"), '[{"id":"1","name":"Attic","apiKeyEnc":"x"');
    store.init();
    expect(store.all()).toEqual([]);
    expect(kept("connections.json")).toHaveLength(1);
    expect(readFileSync(join(dir, kept("connections.json")[0]), "utf8")).toContain("Attic");
  });

  it("is kept aside instead of being written over — settings", () => {
    writeFileSync(join(dir, "settings.json"), "{ not json");
    settings.load();
    expect(kept("settings.json")).toHaveLength(1);
    expect(settings.get().notify.watch.poolHealth).toBe(true);
  });

  it("does not crash the start when the accounts file says null", () => {
    writeFileSync(join(dir, "accounts.json"), "null");
    expect(() => accounts.init()).not.toThrow();
    expect(kept("accounts.json")).toHaveLength(1);
    expect(accounts.all()).toHaveLength(1);
  });

  it("keeps an accounts file that is an object, not a list, before replacing it", () => {
    const before = kept("accounts.json").length;
    writeFileSync(join(dir, "accounts.json"), '{"oops":true}');
    accounts.init();
    expect(kept("accounts.json").length).toBe(before + 1);
  });
});

describe("writing state", () => {
  it("leaves no temporary file behind", () => {
    paths.writeState(join(dir, "probe.json"), "{}");
    expect(readFileSync(join(dir, "probe.json"), "utf8")).toBe("{}");
    expect(readdirSync(dir).filter((f) => f.includes(".tmp-"))).toEqual([]);
  });

  it("stops once a restore has been written, so old state cannot go back over it", () => {
    const file = join(dir, "frozen.json");
    paths.writeState(file, "restored");
    paths.freezeState();
    paths.writeState(file, "what was in memory");
    expect(readFileSync(file, "utf8")).toBe("restored");
  });
});

describe("recovery codes", () => {
  it("still work when the authenticator's secret cannot be decrypted", () => {
    accounts.init();
    const me = accounts.all()[0];
    accounts.setMfa(me.id, "JBSWY3DPEHPK3PXP", ["AAAAA-BBBBB-CCCCC-DDDDD"]);
    // The console's secret changed under it.
    me.mfa.secretEnc = encryptedBy("some-other-secret", "JBSWY3DPEHPK3PXP");
    expect(accounts.mfaSecret(me)).toBeNull();
    expect(accounts.checkSecondFactor(me.id, "123456")).toBe(false);
    expect(accounts.checkSecondFactor(me.id, "aaaaa bbbbb ccccc ddddd")).toBe(true);
    // Used once.
    expect(accounts.checkSecondFactor(me.id, "AAAAA-BBBBB-CCCCC-DDDDD")).toBe(false);
  });

  it("are stored salted, and the old unsalted ones are still accepted", async () => {
    const { createHash } = await import("node:crypto");
    const me = accounts.all()[0];
    accounts.setMfa(me.id, "JBSWY3DPEHPK3PXP", ["AAAAA-BBBBB-CCCCC-DDDDD", "AAAAA-BBBBB-CCCCC-DDDDD"]);
    const [one, two] = me.mfa.recoveryHashes;
    expect(one).toMatch(/^r2\$/);
    expect(one).not.toBe(two);
    me.mfa.recoveryHashes = [createHash("sha256").update("0123456789").digest("hex")];
    expect(accounts.consumeRecovery(me.id, "01234-56789")).toBe(true);
  });
});

describe("restoring a backup", () => {
  const b64 = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64");
  const admin = {
    id: "1",
    username: "admin",
    role: "admin",
    hash: "scrypt$00$00",
    mfa: { enabled: false, secretEnc: null, recoveryHashes: [] },
  };
  const serversFrom = (secret: string) => [
    {
      id: "c1",
      name: "Attic",
      url: "wss://x/api/current",
      apiKeyEnc: encryptedBy(secret, "1-abcdef"),
      isDefault: true,
    },
  ];

  it("is refused when its credentials could not be read here, before anything is written", () => {
    expect(() =>
      planRestore({ "connections.json": b64(serversFrom("other-console-secret")), "accounts.json": b64([admin]) }),
    ).toThrow(/API key for Attic was encrypted with a different secret.*does not include its key.*Nothing was changed/);
  });

  it("re-encrypts for this console when the backup brings its own key", () => {
    const plan = planRestore({
      "connections.json": b64(serversFrom("other-console-secret")),
      "connections.json.key": b64("other-console-secret\n"),
      "accounts.json": b64([admin]),
    });
    expect(plan.rekeyed).toBe(true);
    // The key file is not written beside an environment secret that would override it.
    expect(plan.writes.map(([file]) => file.split("/").pop()).sort()).toEqual(["accounts.json", "connections.json"]);
    const servers = JSON.parse(plan.writes.find(([f]) => f.endsWith("connections.json"))![1].toString());
    expect(store.decrypt(servers[0].apiKeyEnc)).toBe("1-abcdef");
  });

  it("writes the backup's key when no environment secret would override it", () => {
    const plan = planRestore(
      {
        "connections.json": b64(serversFrom("other-console-secret")),
        "connections.json.key": b64("other-console-secret\n"),
      },
      { secretFromEnvironment: "", currentSecret: "generated-here" },
    );
    // The empty value stands in for "SESSION_SECRET is not set".
    expect(plan.rekeyed).toBe(false);
    expect(plan.writes.map(([file]) => file.split("/").pop()).sort()).toEqual([
      "connections.json",
      "connections.json.key",
    ]);
  });

  it("takes a backup made by this console as it is", () => {
    const plan = planRestore({
      "connections.json": b64([{ id: "c1", name: "Attic", apiKeyEnc: store.encrypt("1-abcdef") }]),
      "accounts.json": b64([admin]),
      "settings.json": b64({ theme: "midnight" }),
    });
    expect(plan.rekeyed).toBe(false);
    expect(plan.writes).toHaveLength(3);
  });

  it("is refused when nobody could sign in afterwards", () => {
    expect(() => planRestore({ "accounts.json": b64([{ ...admin, role: "viewer" }]) })).toThrow(/no administrator/);
    expect(() => planRestore({ "accounts.json": b64("[]") })).toThrow(/no administrator/);
  });

  it("is refused when a file in it is damaged", () => {
    expect(() => planRestore({ "connections.json": b64("[{") })).toThrow(/damaged/);
    expect(() => planRestore({ "connections.json": b64({ not: "a list" }) })).toThrow(/not a list/);
  });

  it("ignores names it does not know, so a backup cannot write anywhere else", () => {
    expect(() => planRestore({ "../../etc/cron.d/x": b64("* * * * * root true") })).toThrow(/nothing in it/);
    expect(existsSync("/etc/cron.d/x")).toBe(false);
  });
});
