import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ctxFor, type fakeNas as harnessNas } from "./nasroutes-harness";

/**
 * The end of an outage, and an outage somebody asked for.
 *
 * "Attic is not answering" used to be the last thing said about it: no word
 * when it came back, and the same alarm when the reason it went away was the
 * Restart button in this console.
 */

const dir = mkdtempSync(join(tmpdir(), "eznas-outage-"));
process.env.SETTINGS_FILE = join(dir, "settings.json");
process.env.EVENTS_FILE = join(dir, "events.json");
process.env.DATA_DIR = dir;

interface FakeNas {
  connected: boolean;
  lastError: string | null;
  mail: Array<{ subject: string; text: string }>;
  asked: string[];
  call: (method: string, params?: unknown[]) => Promise<unknown>;
}

function fakeNas(): FakeNas {
  const nas: FakeNas = {
    connected: true,
    lastError: null,
    mail: [],
    asked: [],
    async call(method, params) {
      if (!nas.connected) throw new Error("not connected");
      nas.asked.push(method);
      switch (method) {
        case "disk.details":
          return { used: [], unused: [] };
        case "pool.query":
        case "app.query":
          return [];
        case "disk.temperatures":
          return {};
        case "system.info":
          return { hostname: "attic" };
        case "system.reboot":
        case "system.shutdown":
          // The NAS is gone before it can answer, as the real one is.
          nas.connected = false;
          throw new Error("The connection dropped");
        case "mail.send":
          nas.mail.push((params as Array<{ subject: string; text: string }>)[0]);
          return true;
        default:
          throw new Error(`unexpected ${method}`);
      }
    },
  };
  return nas;
}

let conn = { id: "o0", name: "Attic", isDefault: true };
let nas = fakeNas();

vi.mock("../server/store.js", () => ({
  locked: () => false,
  keyExpiryNotices: () => [],
  all: () => [conn],
  get: () => conn,
  clientFor: () => nas,
  encrypt: (s: string) => `enc:${s}`,
  decrypt: (s: string) => s.replace(/^enc:/, ""),
}));

const pushed: Array<{ hook: string; title: string; detail: string; level: string }> = [];
let failing = new Set<string>();
vi.mock("../server/webhooks.js", () => ({
  deliver: async (hook: { id: string }, p: { title: string; detail: string; level: string }) => {
    if (failing.has(hook.id)) throw new Error("timed out");
    pushed.push({ hook: hook.id, title: p.title, detail: p.detail, level: p.level });
  },
}));

const ownMail: Array<{ subject: string; text: string }> = [];
vi.mock("../server/smtp.js", () => ({
  send: async (_cfg: unknown, mail: { subject: string; text: string }) => {
    ownMail.push(mail);
  },
}));

vi.mock("../server/self-update.js", () => ({ check: async () => ({ updateAvailable: false, latest: null }) }));

const settings = await import("../server/settings.js");
const watcher = await import("../server/monitors.js");
const { handleSystemRoutes } = await import("../server/routes/system.js");

const hook = (id: string, level: "info" | "bad" = "info") => ({
  id,
  kind: "generic" as const,
  url: "https://example.invalid/hook",
  enabled: true,
  level,
});
const noMail = { enabled: false, host: "", port: 587, security: "starttls" as const, user: "", from: "", to: [] };
const ownServer = { ...noMail, enabled: true, host: "smtp.example.com", from: "nas@example.com" };

const MINUTE = 60_000;
/** Check once a minute for this many minutes, as the timer does. */
async function minutes(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await vi.advanceTimersByTimeAsync(MINUTE);
    await watcher.runNow();
  }
}

const titles = () => settings.allEvents().map((e) => e.title);
const back = <T extends { title: string }>(list: T[]): T[] => list.filter((p) => /answering again/.test(p.title));
const down = <T extends { title: string }>(list: T[]): T[] => list.filter((p) => /not answering/.test(p.title));

/** Press the button: the route, as the browser reaches it. */
async function power(action: "reboot" | "shutdown"): Promise<void> {
  const { ctx } = ctxFor(nas as unknown as ReturnType<typeof harnessNas>, "POST", `/api/system/power?c=${conn.id}`, {
    action,
    confirm: "attic",
  });
  expect(await handleSystemRoutes(ctx)).toBe(true);
}

let n = 0;
beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-12T10:00:00Z") });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  // A server of its own each time: what the watcher remembers about one case
  // is not another's.
  conn = { id: `o${++n}`, name: "Attic", isDefault: true };
  nas = fakeNas();
  pushed.length = 0;
  ownMail.length = 0;
  failing = new Set();
  settings.clearEvents();
  for (const e of [...settings.pendingEvents()]) settings.setPending(e.id, null);
  settings.setSmtp(ownServer, "pw");
  settings.patch({
    notify: {
      ...settings.get().notify,
      email: true,
      recipients: ["me@example.com"],
      emailLevel: "info",
      webhooks: [hook("h1")],
      digest: "off",
      watch: { ...settings.get().notify.watch, reachability: true },
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a NAS that comes back", () => {
  it("is announced once, everywhere its going was, with how long it was away", async () => {
    await watcher.runNow();
    nas.connected = false;
    await minutes(12);
    expect(down(pushed)).toHaveLength(1);
    expect(down(ownMail.map((m) => ({ title: m.subject })))).toHaveLength(1);
    expect(back(pushed)).toEqual([]);

    nas.connected = true;
    await minutes(1);
    expect(back(pushed)).toEqual([
      { hook: "h1", title: "Attic is answering again", detail: "It was unreachable for 12 minutes.", level: "info" },
    ]);
    expect(ownMail.map((m) => m.subject)).toEqual([
      "[Attic] Attic is not answering",
      "[Attic] Attic is answering again",
    ]);
    expect(ownMail[1].text).toContain("It was unreachable for 12 minutes.");
    expect(titles()).toContain("Attic is answering again");

    await minutes(30);
    expect(back(pushed)).toHaveLength(1);
    expect(ownMail).toHaveLength(2);
  });

  it("is announced again after the next outage", async () => {
    await watcher.runNow();
    for (let round = 0; round < 2; round++) {
      nas.connected = false;
      await minutes(3);
      nas.connected = true;
      await minutes(2);
    }
    expect(down(pushed)).toHaveLength(2);
    expect(back(pushed)).toHaveLength(2);
  });

  it("reaches a channel that only takes problems, since that channel was told of this one", async () => {
    settings.patch({ notify: { ...settings.get().notify, email: false, webhooks: [hook("serious", "bad")] } });
    await watcher.runNow();
    nas.connected = false;
    await minutes(2);
    nas.connected = true;
    await minutes(1);
    expect(pushed.map((p) => p.title)).toEqual(["Attic is not answering", "Attic is answering again"]);
  });

  it("is not said twice when the outage notice itself arrives late, saying it is over", async () => {
    settings.patch({ notify: { ...settings.get().notify, email: false } });
    await watcher.runNow();
    failing = new Set(["h1"]);
    nas.connected = false;
    await minutes(7);
    expect(pushed).toEqual([]);

    failing = new Set();
    nas.connected = true;
    await minutes(5);
    expect(pushed.map((p) => p.title)).toEqual(["Attic is not answering"]);
    expect(pushed[0].detail).toMatch(/is over now/);
    expect(titles()).not.toContain("Attic is answering again");
  });

  it("goes only to the channels that heard of the outage in time", async () => {
    // Mail through the NAS itself, which cannot send while it is down; the
    // push gets through.
    settings.setSmtp(noMail, null);
    await watcher.runNow();
    nas.connected = false;
    await minutes(9);
    expect(down(pushed)).toHaveLength(1);
    expect(nas.mail).toEqual([]);

    nas.connected = true;
    await minutes(3);
    expect(back(pushed)).toHaveLength(1);
    expect(nas.mail.map((m) => m.subject)).toEqual(["[Attic] Attic is not answering"]);
    expect(nas.mail[0].text).toMatch(/It was over by/);
  });

  it("says nothing when its going was not being watched for", async () => {
    settings.patch({
      notify: { ...settings.get().notify, watch: { ...settings.get().notify.watch, reachability: false } },
    });
    await watcher.runNow();
    nas.connected = false;
    await minutes(4);
    nas.connected = true;
    await minutes(2);
    expect(pushed).toEqual([]);
    expect(ownMail).toEqual([]);
  });

  it("puts a long outage in hours", async () => {
    await watcher.runNow();
    nas.connected = false;
    await minutes(300);
    nas.connected = true;
    await minutes(1);
    expect(back(pushed)[0].detail).toBe("It was unreachable for about 5 hours.");
  });
});

describe("a restart asked for from the console", () => {
  it("is not reported as an outage, and has no all-clear", async () => {
    await watcher.runNow();
    await power("reboot");
    expect(nas.connected).toBe(false);
    await minutes(4);
    nas.connected = true;
    await minutes(3);
    expect(down(pushed)).toEqual([]);
    expect(back(pushed)).toEqual([]);
    expect(ownMail).toEqual([]);
    expect(titles()).toEqual(["attic is restarting"]);
  });

  it("is reported if the NAS is still not answering when the five minutes are over", async () => {
    await watcher.runNow();
    await power("reboot");
    await minutes(5);
    expect(down(pushed)).toEqual([]);
    await minutes(1);
    expect(down(pushed)).toHaveLength(1);

    nas.connected = true;
    await minutes(1);
    // Counted from when it was first found gone, not from when that was said.
    expect(back(pushed).map((p) => p.detail)).toEqual(["It was unreachable for 6 minutes."]);
  });

  it("does not excuse a crash after the restart is done", async () => {
    await watcher.runNow();
    await power("reboot");
    await minutes(2);
    nas.connected = true;
    await minutes(1);
    nas.connected = false;
    await minutes(1);
    expect(down(pushed)).toHaveLength(1);
  });

  it("only excuses the server that was restarted", async () => {
    await watcher.runNow();
    watcher.expectOutage("some-other-server");
    nas.connected = false;
    await minutes(1);
    expect(down(pushed)).toHaveLength(1);
  });
});

describe("a shutdown asked for from the console", () => {
  it("is never reported, however long the NAS stays off", async () => {
    await watcher.runNow();
    await power("shutdown");
    await minutes(90);
    expect(pushed).toEqual([]);
    expect(ownMail).toEqual([]);

    // Switched back on: nothing was announced, so there is nothing to call off.
    nas.connected = true;
    await minutes(2);
    expect(pushed).toEqual([]);

    // And from here on, not answering is news again.
    nas.connected = false;
    await minutes(1);
    expect(down(pushed)).toHaveLength(1);
  });
});
