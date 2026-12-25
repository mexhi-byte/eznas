import { mkdtempSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * The console itself, started for real and spoken to over HTTP.
 *
 * server/index.ts had no test at all — it starts a server when imported, so
 * nothing imported it — and it is where sign-in, the rate limit and both
 * gates live. Each case below is something that was wrong in 1.1.0 and was
 * found by sending the request.
 */

const dir = mkdtempSync(join(tmpdir(), "eznas-http-"));

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

let base = "";
let port = 0;
let totp: typeof import("../server/totp.js");

beforeAll(async () => {
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  Object.assign(process.env, {
    DATA_DIR: dir,
    PORT: String(port),
    UI_USERNAME: "admin",
    UI_PASSWORD: "correct-horse-1",
    SESSION_SECRET: "test-secret-test-secret-test-secret",
    // One proxy in front, so the address is the one the proxy reports — which
    // is what lets a test come from many addresses.
    TRUST_PROXY: "1",
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  totp = await import("../server/totp.js");
  await import("../server/index.js");
  for (let i = 0; i < 50; i++) {
    if (
      await fetch(`${base}/api/session`).then(
        (r) => r.ok,
        () => false,
      )
    )
      return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the console did not start");
});

afterAll(() => vi.restoreAllMocks());

let address = 0;
/** A different client address each time it is called. */
const from = (): Record<string, string> => ({ "x-forwarded-for": `198.51.100.${++address % 250}` });

async function api(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, any>; cookie: string | null }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Record<string, any> = {};
  try {
    parsed = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, body: parsed, cookie: res.headers.get("set-cookie")?.split(";")[0] ?? null };
}

async function signIn(username: string, password: string, code?: string, headers = from()) {
  return api("POST", "/api/login", { username, password, ...(code ? { code } : {}) }, headers);
}

const raw = (text: string): Promise<string> =>
  new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(text));
    let out = "";
    socket.on("data", (d) => (out += d.toString()));
    socket.on("close", () => resolve(out));
    socket.on("error", () => resolve(out));
    setTimeout(() => socket.destroy(), 500);
  });

describe("a request that is not a URL", () => {
  it("is refused without taking the console down", async () => {
    await raw("GET // HTTP/1.1\r\nHost: x\r\n\r\n");
    await raw("GET / HTTP/1.1\r\nHost: a b\r\n\r\n");
    await raw("GET http://[bad HTTP/1.1\r\nHost: x\r\n\r\n");
    await raw("GET /%zz HTTP/1.1\r\nHost: x\r\n\r\n");
    expect((await api("GET", "/api/session")).status).toBe(200);
  });

  it("is refused as a WebSocket upgrade too", async () => {
    await raw(
      "GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
        "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
    );
    await raw(
      "GET /shell HTTP/1.1\r\nHost: a b\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n" +
        "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
    );
    expect((await api("GET", "/api/session")).status).toBe(200);
  });

  it("does not choke on a body that is JSON but not an object", async () => {
    const res = await fetch(`${base}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json", ...from() },
      body: "null",
    });
    expect(res.status).toBe(400);
  });
});

describe("accounts", () => {
  let admin = "";

  beforeAll(async () => {
    admin = (await signIn("admin", "correct-horse-1")).cookie!;
    expect(admin).toBeTruthy();
  });

  it("are not made administrators by leaving the role out", async () => {
    const none = await api("POST", "/api/accounts", { username: "norole", password: "password-1" }, { cookie: admin });
    expect(none.status).toBe(400);
    const typo = await api(
      "POST",
      "/api/accounts",
      { username: "typo", password: "password-1", role: "Viewer" },
      { cookie: admin },
    );
    expect(typo.status).toBe(400);
    const list = await api("GET", "/api/accounts", undefined, { cookie: admin });
    expect(JSON.stringify(list.body)).not.toMatch(/norole|typo/);
  });

  it("are created with the role that was asked for", async () => {
    const made = await api(
      "POST",
      "/api/accounts",
      { username: "vera", password: "viewer-pass-1", role: "viewer" },
      { cookie: admin },
    );
    expect(made.status).toBe(200);
    expect(made.body.role).toBe("viewer");
  });

  it("can switch the console-update notice off and have it stay off", async () => {
    const current = (await api("GET", "/api/settings", undefined, { cookie: admin })).body.notify;
    const saved = await api(
      "PUT",
      "/api/settings",
      { notify: { ...current, watch: { ...current.watch, consoleUpdates: false }, digest: "weekly" } },
      { cookie: admin },
    );
    expect(saved.body.notify.watch.consoleUpdates).toBe(false);
    expect(saved.body.notify.digest).toBe("weekly");
  });
});

describe("deleting a console account", () => {
  it("needs the account's name typed back, checked on the server", async () => {
    const admin = (await signIn("admin", "correct-horse-1")).cookie!;
    const made = await api(
      "POST",
      "/api/accounts",
      { username: "gone", password: "gone-password-1", role: "viewer" },
      { cookie: admin },
    );
    const path = `/api/accounts/${made.body.id}`;
    expect((await api("DELETE", path, {}, { cookie: admin })).status).toBe(400);
    expect((await api("DELETE", path, { confirm: "somebody" }, { cookie: admin })).status).toBe(400);
    const list = await api("GET", "/api/accounts", undefined, { cookie: admin });
    expect(JSON.stringify(list.body)).toMatch(/"gone"/);
    expect((await api("DELETE", path, { confirm: "gone" }, { cookie: admin })).status).toBe(200);
  });
});

describe("signing out", () => {
  it("ends the session on the server, not just in the browser", async () => {
    const { cookie } = await signIn("vera", "viewer-pass-1");
    expect((await api("GET", "/api/accounts", undefined, { cookie: cookie! })).status).toBe(200);
    await api("POST", "/api/logout", {}, { cookie: cookie! });
    // The same cookie, kept by whoever copied it.
    expect((await api("GET", "/api/accounts", undefined, { cookie: cookie! })).status).toBe(401);
  });

  it("leaves the account's other sessions alone", async () => {
    const one = (await signIn("vera", "viewer-pass-1")).cookie!;
    // Issued in a different millisecond, so it is a different cookie.
    await new Promise((r) => setTimeout(r, 5));
    const two = (await signIn("vera", "viewer-pass-1")).cookie!;
    await api("POST", "/api/logout", {}, { cookie: one });
    expect((await api("GET", "/api/accounts", undefined, { cookie: two })).status).toBe(200);
  });
});

describe("the second factor", () => {
  let cookie = "";
  let secret = "";
  let enrolCode = "";

  beforeAll(async () => {
    const admin = (await signIn("admin", "correct-horse-1")).cookie!;
    await api(
      "POST",
      "/api/accounts",
      { username: "tom", password: "tom-password-1", role: "viewer" },
      { cookie: admin },
    );
    cookie = (await signIn("tom", "tom-password-1")).cookie!;
    // A session alone does not start an enrolment: the password does.
    expect((await api("POST", "/api/mfa/begin", {}, { cookie })).status).toBe(400);
    expect((await api("POST", "/api/mfa/begin", { currentPassword: "not-it" }, { cookie })).status).toBe(400);
    const begun = await api("POST", "/api/mfa/begin", { currentPassword: "tom-password-1" }, { cookie });
    secret = begun.body.secret;
    enrolCode = totp.codeFor(secret);
    const enabled = await api("POST", "/api/mfa/enable", { code: enrolCode }, { cookie });
    expect(enabled.status).toBe(200);
    expect(enabled.body.recovery).toHaveLength(8);
    // 80 bits: twenty hex digits.
    expect(enabled.body.recovery[0].replace(/-/g, "")).toHaveLength(20);
    // Turning it on ended the sessions opened without it; this browser was
    // given a new one.
    expect((await api("GET", "/api/accounts", undefined, { cookie })).status).toBe(401);
    cookie = enabled.cookie!;
    expect((await api("GET", "/api/accounts", undefined, { cookie })).status).toBe(200);
  });

  it("does not take the code that enrolled it as a sign-in", async () => {
    const again = await signIn("tom", "tom-password-1", enrolCode);
    expect(again.status).toBe(401);
  });

  it("cannot be replaced by a session alone", async () => {
    const begin = await api("POST", "/api/mfa/begin", {}, { cookie });
    expect(begin.status).toBe(400);
    expect(begin.body.secret).toBeUndefined();
  });

  it("cannot be turned off by a session alone", async () => {
    expect((await api("POST", "/api/mfa/disable", {}, { cookie })).status).toBe(400);
    expect((await api("POST", "/api/mfa/disable", { code: "000000" }, { cookie })).status).toBe(400);
    const mine = (await api("GET", "/api/accounts", undefined, { cookie })).body as unknown as Array<{ mfa: boolean }>;
    expect(mine[0].mfa).toBe(true);
  });

  it("accepts a code once and not a second time", async () => {
    // The step after the one enrolment used, so it is new to the server.
    const code = totp.codeFor(secret, Date.now() + 30_000);
    expect((await signIn("tom", "tom-password-1", code)).status).toBe(200);
    const again = await signIn("tom", "tom-password-1", code);
    expect(again.status).toBe(401);
    expect(again.body.mfaRequired).toBe(true);
  });

  it("stops counting guesses at eight, and says so", async () => {
    let last = 0;
    for (let i = 0; i < 12; i++) {
      last = (await api("POST", "/api/mfa/disable", { code: String(100000 + i) }, { cookie })).status;
    }
    expect(last).toBe(429);
  });
});

describe("the sign-in limit", () => {
  it("is not reset for one account by signing in to another", async () => {
    const here = { "x-forwarded-for": "203.0.113.7" };
    for (let i = 0; i < 7; i++) expect((await signIn("admin", "wrong", undefined, here)).status).toBe(401);
    // Signing in as somebody else, from the same place, in between.
    expect((await signIn("vera", "viewer-pass-1", undefined, here)).status).toBe(200);
    expect((await signIn("admin", "wrong", undefined, here)).status).toBe(401);
    expect((await signIn("admin", "correct-horse-1", undefined, here)).status).toBe(429);
  });

  it("does not believe an address the client made up", async () => {
    // What the client sent, then what the proxy added. Only the second counts.
    const forged = (n: number) => ({
      "x-forwarded-for": `10.9.9.${n}, 203.0.113.99`,
      "cf-connecting-ip": `10.8.8.${n}`,
    });
    let last = 0;
    for (let i = 0; i < 9; i++) last = (await signIn("nobody", "wrong", undefined, forged(i))).status;
    expect(last).toBe(429);
  });

  it("counts by account as well, so many addresses do not mean many guesses", async () => {
    const admin = (await signIn("admin", "correct-horse-1")).cookie!;
    await api(
      "POST",
      "/api/accounts",
      { username: "target", password: "target-pass-1", role: "viewer" },
      { cookie: admin },
    );
    let last = 0;
    for (let i = 0; i < 20; i++) last = (await signIn("target", "wrong")).status;
    expect(last).toBe(401);
    // A new address every time, and still refused — the right password included.
    expect((await signIn("target", "target-pass-1")).status).toBe(429);
    // Nobody else is affected.
    expect((await signIn("vera", "viewer-pass-1")).status).toBe(200);
  });
});

describe("the backup", () => {
  it("carries its key even when the key lives in the environment", async () => {
    const admin = (await signIn("admin", "correct-horse-1")).cookie!;
    const backup = await api("GET", "/api/console/export", undefined, { cookie: admin });
    expect(backup.status).toBe(200);
    expect(backup.body.keySource).toBe("environment");
    expect(Buffer.from(backup.body.files["connections.json.key"], "base64").toString().trim()).toBe(
      "test-secret-test-secret-test-secret",
    );
  });

  it("is not a viewer's to download", async () => {
    const viewer = (await signIn("vera", "viewer-pass-1")).cookie!;
    expect((await api("GET", "/api/console/export", undefined, { cookie: viewer })).status).toBe(403);
    expect((await api("GET", "/api/console/smtp", undefined, { cookie: viewer })).status).toBe(403);
  });
});

describe("the console's own mail settings", () => {
  it("are saved without ever sending the password back", async () => {
    const admin = (await signIn("admin", "correct-horse-1")).cookie!;
    const saved = await api(
      "PUT",
      "/api/console/smtp",
      {
        enabled: true,
        host: "smtp.example.com",
        port: 465,
        security: "tls",
        user: "nas@example.com",
        password: "mail-secret",
        from: "nas@example.com",
        to: ["me@example.com"],
      },
      { cookie: admin },
    );
    expect(saved.status).toBe(200);
    expect(saved.body.hasPassword).toBe(true);
    expect(JSON.stringify(saved.body)).not.toContain("mail-secret");

    // Saved again without a password: the old one stays.
    const again = await api(
      "PUT",
      "/api/console/smtp",
      { ...saved.body, port: 587, security: "starttls" },
      { cookie: admin },
    );
    expect(again.body.hasPassword).toBe(true);
    expect(again.body.port).toBe(587);

    const cleared = await api("PUT", "/api/console/smtp", { ...again.body, password: null }, { cookie: admin });
    expect(cleared.body.hasPassword).toBe(false);
  });

  it("refuse a password over an unencrypted connection", async () => {
    const admin = (await signIn("admin", "correct-horse-1")).cookie!;
    const res = await api(
      "PUT",
      "/api/console/smtp",
      { enabled: true, host: "smtp.example.com", port: 25, security: "none", user: "nas", from: "nas@example.com" },
      { cookie: admin },
    );
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/in the clear/);
  });
});
