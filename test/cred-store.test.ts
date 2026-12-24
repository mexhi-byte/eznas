import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

/**
 * The store, on a console that was running the previous version: two servers
 * whose credentials are in the first format, under SESSION_SECRET.
 */

const dir = mkdtempSync(join(tmpdir(), "eznas-cred-"));
const FILE = join(dir, "connections.json");
const SECRET = "the-secret-this-console-runs-with";
Object.assign(process.env, { DATA_DIR: dir, SESSION_SECRET: SECRET });
delete process.env.DATA_FILE;
delete process.env.EZNAS_KEY_FILE;

vi.spyOn(console, "log").mockImplementation(() => {});
vi.spyOn(console, "error").mockImplementation(() => {});

const store = await import("../server/store.js");
const vault = await import("../server/vault.js");
const paths = await import("../server/paths.js");

const FAST = { N: 1 << 12, r: 8, p: 1 };
const onDisk = () => JSON.parse(readFileSync(FILE, "utf8")) as Array<Record<string, any>>;
const keyOf = (id: string) => {
  const c = store.all().find((x) => x.id === id)!;
  return store.decrypt(c.apiKeyEnc, `conn:${id}:apiKey`);
};

writeFileSync(
  FILE,
  JSON.stringify([
    {
      id: "one",
      name: "attic",
      url: "wss://10.0.0.2/api/current",
      fingerprint: null,
      apiKeyEnc: store.encryptV1ForTests("1-first-key", SECRET),
      sudoEnc: store.encryptV1ForTests("sudo-one", SECRET),
      isDefault: true,
    },
    {
      id: "two",
      name: "cellar",
      url: "ws://10.0.0.3/api/current",
      fingerprint: null,
      apiKeyEnc: store.encryptV1ForTests("2-second-key", SECRET),
      isDefault: false,
    },
  ]),
);

beforeAll(() => store.init());

describe("upgrading from the first format", () => {
  it("still reads every credential", () => {
    expect(keyOf("one")).toBe("1-first-key");
    expect(keyOf("two")).toBe("2-second-key");
    expect(store.sudoPasswordFor(store.get("one")!)).toBe("sudo-one");
  });

  it("has rewritten them on disk in the new envelope, bound to their record", () => {
    const [one, two] = onDisk();
    expect(one.apiKeyEnc).toMatch(/^v2s\./);
    expect(one.sudoEnc).toMatch(/^v2s\./);
    expect(two.apiKeyEnc).toMatch(/^v2s\./);
    expect(vault.contextOf(one.apiKeyEnc)).toBe("conn:one:apiKey");
    expect(vault.contextOf(one.sudoEnc)).toBe("conn:one:sudo");
  });

  it("keeps servers saved before the transport rule working, and marks them", () => {
    expect(store.publicView(store.get("one")!).insecure).toBe("unpinned");
    expect(store.publicView(store.get("two")!).insecure).toBe("plain");
  });
});

describe("a credential in the wrong place", () => {
  it("is refused when one server's key is pasted onto another's record", () => {
    const [one, two] = store.all();
    const swapped = { ...two, apiKeyEnc: one.apiKeyEnc };
    expect(() => store.clientFor(swapped)).toThrow(/different record/);
  });

  it("is refused when the sudo password is put in the key field", () => {
    const one = store.get("one")!;
    expect(() => store.clientFor({ ...one, id: "one", apiKeyEnc: one.sudoEnc! })).toThrow(/different record/);
  });
});

describe("what is said about a server", () => {
  it("never includes the key, the password or their sealed forms", () => {
    const text = JSON.stringify(store.all().map(store.publicView));
    for (const secret of ["1-first-key", "2-second-key", "sudo-one", "apiKeyEnc", "sudoEnc", "v2s."]) {
      expect(text).not.toContain(secret);
    }
    expect(store.publicView(store.get("one")!)).toMatchObject({ hasKey: true, hasSudo: true });
  });
});

describe("where a key may be sent", () => {
  it("refuses plain ws:// until someone accepts it", () => {
    expect(store.transportProblem("ws://10.0.0.9/api/current", null, false)).toMatch(/unencrypted/);
    expect(store.transportProblem("ws://10.0.0.9/api/current", null, true)).toBeNull();
  });
  it("refuses wss:// with nothing pinned until someone accepts it", () => {
    expect(store.transportProblem("wss://10.0.0.9/api/current", null, false)).toMatch(/pinned/);
    expect(store.transportProblem("wss://10.0.0.9/api/current", "ab".repeat(32), false)).toBeNull();
    expect(store.transportProblem("wss://10.0.0.9/api/current", null, true)).toBeNull();
  });
  it("does not treat the same machine as a network", () => {
    expect(store.transportProblem("ws://127.0.0.1:8080/api/current", null, false)).toBeNull();
    expect(store.transportProblem("ws://localhost/api/current", null, false)).toBeNull();
  });
  it("does not open a socket to test a key over a link nobody accepted", async () => {
    const r = await store.test({ url: "ws://10.255.255.1/api/current", apiKey: "9-do-not-send" });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/unencrypted/);
    expect(r.error).not.toContain("9-do-not-send");
  });
});

/** A stand-in NAS: keys it accepts, and a way to make any call fail. */
function fakeNas(opts: { failOn?: string; uselessNewKey?: boolean } = {}) {
  const keys = new Map<number, string>([[1, "1-first-key"]]);
  const calls: string[] = [];
  const client = (signedInWith: string) => ({
    async call<T>(method: string, params: unknown[] = []): Promise<T> {
      calls.push(method);
      if (![...keys.values()].includes(signedInWith)) throw new Error(`the API key was rejected: ${signedInWith}`);
      if (opts.failOn === method) throw new Error(`${method} failed (sent ${signedInWith})`);
      if (method === "auth.me")
        return { pw_name: "truenas_admin", pw_uid: 950, privilege: { roles: ["FULL_ADMIN"] } } as T;
      if (method === "system.info") return { version: "25.04.2" } as T;
      if (method === "api_key.create") {
        const id = Math.max(...keys.keys()) + 1;
        const key = `${id}-${"n".repeat(64)}`;
        if (!opts.uselessNewKey) keys.set(id, key);
        return { id, key } as T;
      }
      if (method === "api_key.delete") {
        keys.delete(Number(params[0]));
        return true as T;
      }
      if (method === "api_key.query")
        return [{ id: 2, name: "eznas", expires_at: { $date: Date.UTC(2031, 0, 1) } }] as T;
      throw new Error(`unexpected ${method}`);
    },
    close() {},
  });
  return { keys, calls, io: () => ({ current: client(keyOf("one")), connect: client }) };
}

describe("replacing the key this console holds", () => {
  it("leaves the old key in use when the NAS will not make a new one", async () => {
    const nas = fakeNas({ failOn: "api_key.create" });
    await expect(store.rotateKey("one", nas.io())).rejects.toThrow(/current one is still in use/);
    expect(keyOf("one")).toBe("1-first-key");
    expect([...nas.keys.keys()]).toEqual([1]);
  });

  it("does not quote the key in the error it gives", async () => {
    const nas = fakeNas({ failOn: "api_key.create" });
    const message = await store.rotateKey("one", nas.io()).then(
      () => "",
      (e: Error) => e.message,
    );
    expect(message).not.toContain("1-first-key");
    expect(message).toContain("[hidden]");
  });

  it("leaves the old key in use, and removes the new one, when the new one does not work", async () => {
    const nas = fakeNas({ uselessNewKey: true });
    await expect(store.rotateKey("one", nas.io())).rejects.toThrow(/did not work/);
    expect(keyOf("one")).toBe("1-first-key");
    expect(nas.calls).toContain("api_key.delete");
    expect(onDisk()[0].apiKeyEnc).toBe(store.get("one")!.apiKeyEnc);
  });

  it("leaves the old key in use, and removes the new one, when it cannot be saved", async () => {
    const nas = fakeNas();
    chmodSync(dir, 0o500);
    try {
      await expect(store.rotateKey("one", nas.io())).rejects.toThrow(/could not be saved/);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(keyOf("one")).toBe("1-first-key");
    expect([...nas.keys.keys()]).toEqual([1]);
  });

  it("keeps the new key and says so when only removing the old one fails", async () => {
    const nas = fakeNas({ failOn: "api_key.delete" });
    const done = await store.rotateKey("one", nas.io());
    expect(done.oldKeyRemoved).toBe(false);
    expect(done.warning).toMatch(/could not be removed/);
    expect(keyOf("one")).toBe(`2-${"n".repeat(64)}`);
    // Put the first key back for the next case.
    store.update("one", { apiKey: "1-first-key" });
  });

  it("creates, proves, saves, then deletes — in that order", async () => {
    const nas = fakeNas();
    const done = await store.rotateKey("one", nas.io());
    expect(done).toMatchObject({ ok: true, oldKeyRemoved: true });
    expect(done.keyInfo).toMatchObject({ user: "truenas_admin", root: false, fullAdmin: true });
    expect(keyOf("one")).toBe(`2-${"n".repeat(64)}`);
    expect([...nas.keys.keys()]).toEqual([2]);
    const order = nas.calls.filter((m) => ["api_key.create", "system.info", "api_key.delete"].includes(m));
    expect(order).toEqual(["api_key.create", "system.info", "api_key.delete"]);
    expect(vault.contextOf(onDisk()[0].apiKeyEnc)).toBe("conn:one:apiKey");
  });
});

describe("a key that is about to run out", () => {
  const conn = (expiresAt: number | null) =>
    ({ ...store.get("one")!, keyInfo: { ...store.get("one")!.keyInfo!, expiresAt } }) as any;
  const now = Date.UTC(2027, 0, 1);
  const DAY = 86_400_000;

  it("is a notice inside two weeks", () => {
    const [n] = store.keyExpiryNotices([conn(now + 10 * DAY)], now);
    expect(n).toMatchObject({ key: "nas:keyexpiry:one", level: "warning", daysLeft: 10 });
  });
  it("is urgent in the last days and after", () => {
    expect(store.keyExpiryNotices([conn(now + 2 * DAY)], now)[0].level).toBe("critical");
    expect(store.keyExpiryNotices([conn(now - DAY)], now)[0].title).toMatch(/has expired/);
  });
  it("is nothing when far off or never", () => {
    expect(store.keyExpiryNotices([conn(now + 40 * DAY), conn(null)], now)).toEqual([]);
  });
});

describe("the lock", () => {
  const PASS = "a sentence nobody wrote down";

  it("is off until someone turns it on", () => {
    expect(store.lockState()).toMatchObject({ enabled: false, locked: false });
  });

  it("refuses a passphrase too short to be one", () => {
    expect(() => store.enableLock("short", FAST)).toThrow(/at least 10/);
  });

  it("seals every credential under a key that is not on disk", () => {
    store.enableLock(PASS, FAST);
    expect(store.lockState()).toMatchObject({ enabled: true, locked: false });
    for (const c of onDisk()) expect(c.apiKeyEnc).toMatch(/^v2k\./);
    expect(onDisk()[0].sudoEnc).toMatch(/^v2k\./);
    const everything = readFileSync(FILE, "utf8") + readFileSync(`${FILE}.lock`, "utf8");
    expect(everything).not.toContain(PASS);
    // The console's own secret no longer opens them.
    expect(() => vault.open(onDisk()[0].apiKeyEnc, SECRET)).toThrow();
    expect(keyOf("two")).toBe("2-second-key");
  });

  it("answers 423 for anything that needs a credential once the key is forgotten", () => {
    store.lockNow();
    expect(store.locked()).toBe(true);
    const attempt = () => store.clientFor(store.get("one")!);
    expect(attempt).toThrow(store.LockedError);
    try {
      attempt();
    } catch (e) {
      expect((e as { status: number }).status).toBe(423);
    }
    expect(() => store.sudoPasswordFor(store.get("one")!)).toThrow(store.LockedError);
    expect(() => store.add({ name: "x", url: "wss://x/api/current", apiKey: "3-x" })).toThrow(store.LockedError);
    expect(() => store.update("one", { apiKey: "3-x" })).toThrow(store.LockedError);
    expect(store.all()).toHaveLength(2);
  });

  it("still lets a server be renamed while locked", () => {
    expect(store.update("two", { name: "cellar 2" }).name).toBe("cellar 2");
  });

  it("stays locked for a wrong passphrase", () => {
    expect(() => store.unlock("not the sentence at all")).toThrow(/not the one/);
    expect(store.locked()).toBe(true);
  });

  it("opens for the right one", () => {
    store.unlock(PASS);
    expect(store.locked()).toBe(false);
    expect(keyOf("two")).toBe("2-second-key");
  });

  it("changes passphrase without touching the credentials", () => {
    const before = readFileSync(FILE, "utf8");
    expect(() => store.changePassphrase("wrong old passphrase", "another long sentence", FAST)).toThrow(/not the one/);
    store.changePassphrase(PASS, "another long sentence", FAST);
    expect(readFileSync(FILE, "utf8")).toBe(before);
    store.lockNow();
    expect(() => store.unlock(PASS)).toThrow();
    store.unlock("another long sentence");
    expect(keyOf("two")).toBe("2-second-key");
  });

  it("cannot be turned off while locked", () => {
    store.lockNow();
    expect(() => store.disableLock()).toThrow(store.LockedError);
    store.unlock("another long sentence");
  });

  it("goes back to the console's own key when turned off", () => {
    store.disableLock();
    expect(existsSync(`${FILE}.lock`)).toBe(false);
    for (const c of onDisk()) expect(c.apiKeyEnc).toMatch(/^v2s\./);
    expect(keyOf("two")).toBe("2-second-key");
  });
});

describe("a backup from another console", () => {
  it("can tell what it could read", () => {
    const theirs = vault.seal("9-theirs", "the other console's own secret", "conn:nine:apiKey");
    expect(store.decryptsUnder(theirs, "the other console's own secret")).toBe(true);
    expect(store.decryptsUnder(theirs, SECRET)).toBe(false);
  });
  it("re-seals under this console's secret and keeps the record it belongs to", () => {
    const theirs = vault.seal("9-theirs", "the other console's own secret", "conn:nine:apiKey");
    const ours = store.reencryptFrom(theirs, "the other console's own secret");
    expect(store.decrypt(ours, "conn:nine:apiKey")).toBe("9-theirs");
  });
  it("still reads the first format from an older backup", () => {
    const old = store.encryptV1ForTests("8-old", "an older console's secret here");
    expect(store.decryptsUnder(old, "an older console's secret here")).toBe(true);
    expect(store.decrypt(store.reencryptFrom(old, "an older console's secret here"))).toBe("8-old");
  });
});

describe("replacing the encryption key", () => {
  it("is refused when the key comes from the environment, and changes nothing", () => {
    const before = readFileSync(FILE, "utf8");
    expect(() => store.rekey([FILE])).toThrow(/SESSION_SECRET/);
    expect(readFileSync(FILE, "utf8")).toBe(before);
    paths.thawStateForTests();
  });
});
