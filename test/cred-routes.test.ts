import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startMock, type RunningMock } from "../mock/truenas-mock.js";

/**
 * The connection routes on a running console, against the mock NAS — and
 * every response they give, searched for the key and the password.
 */

const dir = mkdtempSync(join(tmpdir(), "eznas-credroutes-"));
const KEY = "1-mock";
const SUDO = "the-sudo-password-of-the-nas";
const PASS = "a passphrase long enough to use";

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

let base = "";
let cookie = "";
let mock: RunningMock;
let store: typeof import("../server/store.js");
/** Every response body any test received, verbatim. */
const seen: string[] = [];

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  seen.push(text);
  const set = res.headers.get("set-cookie")?.split(";")[0];
  if (set) cookie = set;
  let parsed: Record<string, any> = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, body: parsed };
}

beforeAll(async () => {
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  Object.assign(process.env, {
    DATA_DIR: dir,
    PORT: String(port),
    UI_USERNAME: "admin",
    UI_PASSWORD: "correct-horse-1",
    SESSION_SECRET: "cred-routes-secret-cred-routes-secret",
  });
  delete process.env.DATA_FILE;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  mock = await startMock(0);
  await import("../server/index.js");
  store = await import("../server/store.js");
  for (let i = 0; i < 50; i++) {
    if (
      await fetch(`${base}/api/session`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    await new Promise((r) => setTimeout(r, 50));
  }
  expect((await api("POST", "/api/login", { username: "admin", password: "correct-horse-1" })).status).toBe(200);
});

afterAll(async () => {
  store.closeAll();
  await mock.close();
  vi.restoreAllMocks();
});

let id = "";

describe("adding a server", () => {
  it("refuses a plain ws:// address nobody accepted, and saves nothing", async () => {
    const r = await api("POST", "/api/connections", { name: "far", url: "ws://10.255.255.1", apiKey: "5-nope" });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/unencrypted/);
    expect((await api("GET", "/api/connections")).body).toEqual([]);
  });

  it("refuses wss:// with no certificate pinned", async () => {
    const r = await api("POST", "/api/connections", { name: "far", url: "wss://10.255.255.1", apiKey: "5-nope" });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/pinned/);
  });

  it("will not even test a key over such a link", async () => {
    const r = await api("POST", "/api/connections/test", { url: "ws://10.255.255.1", apiKey: "5-nope" });
    expect(r.body.ok).toBe(false);
    expect(r.body.error).toMatch(/unencrypted/);
  }, 15_000);

  it("saves one that someone accepted, and remembers that they did", async () => {
    const r = await api("POST", "/api/connections", {
      name: "far",
      url: "ws://10.255.255.1",
      apiKey: "5-accepted-anyway",
      allowInsecure: true,
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ allowInsecure: true, insecure: "plain", hasKey: true });
    const gone = await api("DELETE", `/api/connections/${r.body.id}`, { confirm: "far" });
    expect(gone.status).toBe(200);
  });

  it("says whose key it is and whether it expires", async () => {
    const tested = await api("POST", "/api/connections/test", { url: mock.url, apiKey: KEY });
    expect(tested.body).toMatchObject({ ok: true, keyInfo: { user: "truenas_admin", root: false, fullAdmin: true } });
    const r = await api("POST", "/api/connections", { name: "attic", url: mock.url, apiKey: KEY, sudoPassword: SUDO });
    expect(r.status).toBe(200);
    id = r.body.id;
    expect(r.body).toMatchObject({ hasKey: true, hasSudo: true, insecure: null });
    expect(r.body.keyInfo).toMatchObject({ user: "truenas_admin", keyId: 1, expiresAt: null });
  });
});

describe("removing a server", () => {
  it("needs its name typed back, checked on the server", async () => {
    expect((await api("DELETE", `/api/connections/${id}`, {})).status).toBe(400);
    expect((await api("DELETE", `/api/connections/${id}`, { confirm: "cellar" })).status).toBe(400);
    expect((await api("GET", "/api/connections")).body).toHaveLength(1);
  });
});

describe("replacing the key", () => {
  it("needs the server's name typed back", async () => {
    expect((await api("POST", `/api/connections/${id}/rotate-key`, {})).status).toBe(400);
  });

  it("makes a new key on the NAS, uses it, and removes the old one", async () => {
    const r = await api("POST", `/api/connections/${id}/rotate-key`, { confirm: "attic" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, oldKeyRemoved: true, keyInfo: { keyId: 2, user: "truenas_admin" } });
    // The old key no longer signs in; the console still reaches the NAS.
    expect((await api("POST", "/api/connections/test", { url: mock.url, apiKey: KEY })).body.ok).toBe(false);
    expect((await api("POST", `/api/connections/${id}/inspect`, {})).body.keyInfo.keyId).toBe(2);
  });
});

describe("the lock, over HTTP", () => {
  it("is not changed without the account's own password", async () => {
    expect((await api("POST", "/api/console/lock", { passphrase: PASS })).status).toBe(400);
    expect((await api("POST", "/api/console/lock", { passphrase: PASS, currentPassword: "wrong" })).status).toBe(400);
    expect((await api("GET", "/api/console/lock")).body).toMatchObject({ enabled: false, locked: false });
  });

  it("turns on", async () => {
    const r = await api("POST", "/api/console/lock", { passphrase: PASS, currentPassword: "correct-horse-1" });
    expect(r.body).toMatchObject({ enabled: true, locked: false });
  });

  it("answers 423 on NAS routes after a restart, while sign-in and the server list still work", async () => {
    store.lockNow(); // what a restart does to the key in memory
    expect((await api("GET", "/api/console/lock")).body).toMatchObject({ enabled: true, locked: true });
    const nas = await api("GET", "/api/pools");
    expect(nas.status).toBe(423);
    expect(nas.body.error).toMatch(/locked/);
    expect((await api("GET", "/api/session")).status).toBe(200);
    expect((await api("GET", "/api/connections")).body).toHaveLength(1);
    expect((await api("POST", `/api/connections/${id}/rotate-key`, { confirm: "attic" })).status).toBe(423);
  });

  it("stays locked for a wrong passphrase and opens for the right one", async () => {
    expect((await api("POST", "/api/console/unlock", { passphrase: "not it, whatever it is" })).status).toBe(400);
    expect((await api("GET", "/api/pools")).status).toBe(423);
    const r = await api("POST", "/api/console/unlock", { passphrase: PASS });
    expect(r.body).toMatchObject({ enabled: true, locked: false });
    expect((await api("GET", "/api/pools")).status).toBe(200);
  });

  it("stops taking guesses after five wrong ones", async () => {
    store.lockNow();
    const statuses = [];
    for (let i = 0; i < 6; i++)
      statuses.push((await api("POST", "/api/console/unlock", { passphrase: `guess ${i} is wrong` })).status);
    expect(statuses.at(-1)).toBe(429);
    // Even the right passphrase waits out the pause.
    expect((await api("POST", "/api/console/unlock", { passphrase: PASS })).status).toBe(429);
    store.unlock(PASS);
  });
});

describe("everything these routes ever said", () => {
  it("never contained a key, a password, a passphrase or a sealed value", () => {
    const disk = readFileSync(join(dir, "connections.json"), "utf8");
    const sealed = [...disk.matchAll(/"(v2[sk]\.[^"]+)"/g)].map((m) => m[1]);
    expect(sealed.length).toBeGreaterThan(0);
    const all = seen.join("\n");
    for (const secret of [KEY, SUDO, PASS, "5-accepted-anyway", "m".repeat(64), "apiKeyEnc", "sudoEnc", ...sealed]) {
      expect(all.includes(secret), `a response contained ${secret.slice(0, 12)}…`).toBe(false);
    }
  });

  it("and neither did the audit log", () => {
    const log = readFileSync(join(dir, "audit.jsonl"), "utf8");
    for (const secret of [SUDO, PASS, "m".repeat(64), "5-accepted-anyway"]) expect(log).not.toContain(secret);
    expect(log).toContain("key-rotated");
    expect(log).toContain("unlock-failed");
  });
});
