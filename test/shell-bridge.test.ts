import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startMock, type RunningMock } from "../mock/truenas-mock.js";

/**
 * The shell proxy, end to end: a browser's socket on one side, a NAS that
 * behaves like a real 25.04 on the other.
 *
 * Three things only a real NAS showed. Its shell endpoint ignores a command it
 * is handed, so an app's logs asked for as `docker logs …` opened a shell on
 * the host. Its shell has no terminal for a moment after the session is named,
 * and a size sent in that moment is accepted and lost. And the page sends its
 * size before this proxy has even fetched a token.
 */

const dir = mkdtempSync(join(tmpdir(), "eznas-bridge-"));
process.env.ACCOUNTS_FILE = join(dir, "accounts.json");
process.env.DATA_FILE = join(dir, "connections.json");
process.env.SESSION_SECRET = "0123456789abcdef0123456789abcdef";
process.env.UI_PASSWORD = "adminadminadmin";

// Imported after the environment is set: these modules read their file paths at
// module scope, so an earlier import would bind the production ones.
const accounts = await import("../server/accounts.js");
const store = await import("../server/store.js");
const { COOKIE, issue } = await import("../server/auth.js");
const { handleUpgrade } = await import("../server/shell.js");

let mock: RunningMock;
let front: Server;
let base = "";
let cookie = "";
const open: WebSocket[] = [];

beforeAll(async () => {
  mock = await startMock(0);
  accounts.init();
  store.init();
  const conn = store.add({ name: "mock", url: mock.url, apiKey: "1-mock", allowInsecure: true });
  cookie = `${COOKIE}=${issue(accounts.byName("admin")!.id)}`;
  front = createServer();
  front.on("upgrade", (req, socket, head) => void handleUpgrade(req, socket, head));
  await new Promise<void>((r) => front.listen(0, "127.0.0.1", r));
  base = `ws://127.0.0.1:${(front.address() as { port: number }).port}/shell?c=${conn.id}`;
});

afterAll(async () => {
  for (const ws of open) ws.terminate();
  store.closeAll();
  front.closeAllConnections();
  await new Promise<void>((r) => front.close(() => r()));
  mock.server.closeAllConnections();
  await mock.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The page's side of a shell: everything printed so far, and a way to wait for some of it. */
function page(query = "") {
  const ws = new WebSocket(`${base}${query}`, { headers: { cookie } });
  open.push(ws);
  let printed = "";
  ws.on("message", (raw) => (printed += raw.toString()));
  const until = async (what: RegExp, ms = 5000) => {
    const stop = Date.now() + ms;
    while (!what.test(printed)) {
      if (Date.now() > stop) throw new Error(`never printed ${what}; got ${JSON.stringify(printed)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    return printed;
  };
  return { ws, until, printed: () => printed };
}

const settled = async <T>(read: () => T | undefined, ms = 5000): Promise<T> => {
  const stop = Date.now() + ms;
  for (;;) {
    const got = read();
    if (got !== undefined) return got;
    if (Date.now() > stop) throw new Error("the shell never took the size");
    await new Promise((r) => setTimeout(r, 20));
  }
};

const NEXTCLOUD = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

describe("an app's console", () => {
  it("reads logs from the NAS's own log stream, not from a shell", async () => {
    const logs = page(`&mode=logs&app=nextcloud&container=${NEXTCLOUD}`);
    // The line the stream sends, stamped. The shell endpoint would have
    // answered with a prompt on the host instead, and no shell is opened.
    const text = await logs.until(/mock log line 1/);
    expect(text).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d \[info\]/);
    expect(text).not.toMatch(/demo-nas\$|root@container/);
    expect(mock.shells()).toEqual([]);
    logs.ws.close();
  });

  it("refuses logs for a container that is not that app's", async () => {
    const logs = page(`&mode=logs&app=plex&container=${NEXTCLOUD}`);
    await logs.until(/plex has no container a1b2c3d4e5f6/);
  });

  it("opens a shell inside the container by naming the app and the container", async () => {
    const exec = page(`&mode=exec&app=nextcloud&container=${NEXTCLOUD}`);
    // Sent as a command line instead, the NAS ignored it and this was a
    // prompt on the NAS itself.
    const text = await exec.until(/[$#] $/);
    expect(text).toContain("root@container:/# ");
    expect(text).not.toContain("demo-nas$");
    exec.ws.close();
  });

  it("gives the Terminal page a shell on the NAS", async () => {
    const term = page();
    expect(await term.until(/[$#] $/)).toContain("demo-nas$ ");
    term.ws.close();
  });
});

describe("the terminal's size", () => {
  const size = { cols: 132, rows: 43 };

  it("is not lost when the page sends it before the shell exists", async () => {
    const before = new Set(mock.shells().map((s) => s.id));
    const term = page();
    // What the page does: its size, the moment the socket opens — which is
    // before the token has been asked for, let alone the shell opened.
    term.ws.on("open", () => term.ws.send(JSON.stringify({ resize: size })));
    await term.until(/demo-nas\$ $/);
    const mine = await settled(() => mock.shells().find((s) => !before.has(s.id) && s.cols > 0));
    expect(mine).toMatchObject(size);
    term.ws.close();
  });

  it("is sent again once the shell speaks, because the first time fell on deaf ears", async () => {
    const before = new Set(mock.shells().map((s) => s.id));
    const term = page();
    term.ws.on("open", () => term.ws.send(JSON.stringify({ resize: size })));
    const mine = await settled(() => mock.shells().find((s) => !before.has(s.id) && s.cols > 0));
    // The NAS named the session, was sent the size, said "done" and did
    // nothing: its shell had no terminal yet. Only the second asking counted.
    expect(mine.lost).toBeGreaterThan(0);
    expect(mine).toMatchObject(size);
    term.ws.close();
  });

  it("follows the window afterwards", async () => {
    const before = new Set(mock.shells().map((s) => s.id));
    const term = page();
    await term.until(/demo-nas\$ $/);
    term.ws.send(JSON.stringify({ resize: { cols: 90, rows: 30 } }));
    const mine = await settled(() => mock.shells().find((s) => !before.has(s.id) && s.cols > 0));
    expect(mine).toMatchObject({ cols: 90, rows: 30, lost: 0 });
    term.ws.close();
  });
});
