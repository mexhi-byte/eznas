import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The watcher, minute by minute.
 *
 * The first round of notification fixes was tested by making one attempt and
 * jumping twenty minutes. Checked every minute, the way it really runs, the
 * late "your NAS was down" mail was never sent at all: the notice was deleted
 * the moment the NAS came back, before the retry timer had come round.
 */

const dir = mkdtempSync(join(tmpdir(), "eznas-watch2-"));
process.env.SETTINGS_FILE = join(dir, "settings.json");
process.env.EVENTS_FILE = join(dir, "events.json");
process.env.DATA_DIR = dir;

interface FakeNas {
  connected: boolean;
  lastError: string | null;
  pools: unknown[];
  apps: Array<{ name: string; state: string; upgrade_available?: boolean; latest_version?: string }>;
  mail: Array<{ subject: string; text: string }>;
  mailFails: boolean;
  call: (method: string, params?: unknown[]) => Promise<unknown>;
}

function fakeNas(): FakeNas {
  const nas: FakeNas = {
    connected: true,
    lastError: null,
    pools: [],
    apps: [],
    mail: [],
    mailFails: false,
    async call(method, params) {
      if (!nas.connected) throw new Error("not connected");
      switch (method) {
        case "disk.details":
          return { used: [{ name: "sda", serial: "S1" }], unused: [] };
        case "pool.query":
          return nas.pools;
        case "disk.temperatures":
          return { sda: 31 };
        case "app.query":
          return nas.apps;
        case "mail.send":
          if (nas.mailFails) throw new Error("SMTP said no");
          nas.mail.push((params as Array<{ subject: string; text: string }>)[0]);
          return true;
        default:
          throw new Error(`unexpected ${method}`);
      }
    },
  };
  return nas;
}

const conns = [
  { id: "a", name: "Attic", isDefault: true },
  { id: "b", name: "Basement", isDefault: false },
];
let active = conns.slice(0, 1);
const nases: Record<string, FakeNas> = { a: fakeNas(), b: fakeNas() };
let unreadable = new Set<string>();

vi.mock("../server/store.js", () => ({
  locked: () => false,
  keyExpiryNotices: () => [],
  all: () => active,
  get: () => active[0],
  clientFor: (c: { id: string }) => {
    if (unreadable.has(c.id)) throw new Error("Unsupported state or unable to authenticate data");
    return nases[c.id];
  },
  encrypt: (s: string) => `enc:${s}`,
  decrypt: (s: string) => s.replace(/^enc:/, ""),
}));

const sent: Array<{ hook: string; title: string; detail: string }> = [];
let hookFails = false;
let hookDelay = 0;
vi.mock("../server/webhooks.js", () => ({
  deliver: async (hook: { id: string }, p: { title: string; detail: string }) => {
    if (hookDelay) await new Promise((r) => setTimeout(r, hookDelay));
    if (hookFails) throw new Error("timed out");
    sent.push({ hook: hook.id, title: p.title, detail: p.detail });
  },
}));

const ownMail: Array<{ to: string[]; subject: string; text: string }> = [];
let ownMailFails = false;
vi.mock("../server/smtp.js", () => ({
  send: async (_cfg: unknown, mail: { to: string[]; subject: string; text: string }) => {
    if (ownMailFails) throw new Error("connection refused");
    ownMail.push(mail);
  },
}));

vi.mock("../server/self-update.js", () => ({ check: async () => ({ updateAvailable: false, latest: null }) }));

const settings = await import("../server/settings.js");
const watcher = await import("../server/monitors.js");

const hook = {
  id: "h1",
  kind: "generic" as const,
  url: "https://example.invalid/hook",
  enabled: true,
  level: "info" as const,
};
const noMail = { enabled: false, host: "", port: 587, security: "starttls" as const, user: "", from: "", to: [] };

const MINUTE = 60_000;
/** Check once a minute for this many minutes, as the timer does. */
async function minutes(n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await vi.advanceTimersByTimeAsync(MINUTE);
    await watcher.runNow();
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-12T10:00:00Z") });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  active = conns.slice(0, 1);
  nases.a = fakeNas();
  nases.b = fakeNas();
  unreadable = new Set();
  sent.length = 0;
  ownMail.length = 0;
  hookFails = false;
  hookDelay = 0;
  ownMailFails = false;
  settings.clearEvents();
  for (const e of [...settings.pendingEvents()]) settings.setPending(e.id, null);
  settings.setSmtp(noMail, null);
  settings.patch({
    notify: {
      ...settings.get().notify,
      email: true,
      recipients: ["me@example.com"],
      emailLevel: "info",
      webhooks: [],
      digest: "off",
    },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the only NAS going down, checked every minute", () => {
  for (const outage of [10, 45, 180]) {
    it(`is mailed about once it is back, after ${outage} minutes`, async () => {
      await watcher.runNow();
      nases.a.connected = false;
      await minutes(outage);
      expect(nases.a.mail).toHaveLength(0);

      nases.a.connected = true;
      await minutes(3);

      const about = nases.a.mail.filter((m) => /not answering/.test(m.subject));
      expect(about).toHaveLength(1);
      expect(about[0].text).toMatch(/late/);
      expect(about[0].text).toMatch(/It was over by/);
      // Delivered, so nothing is still owed and nothing is sent twice.
      expect(settings.pendingEvents()).toHaveLength(0);
      await minutes(120);
      expect(nases.a.mail.filter((m) => /not answering/.test(m.subject))).toHaveLength(1);
    });
  }

  it("is reported again the next time, not taken for the first outage", async () => {
    await watcher.runNow();
    for (let round = 0; round < 2; round++) {
      nases.a.connected = false;
      await minutes(5);
      nases.a.connected = true;
      await minutes(2);
    }
    expect(nases.a.mail.filter((m) => /not answering/.test(m.subject))).toHaveLength(2);
  });

  it("is mailed while it lasts when the console has a mail server of its own", async () => {
    settings.setSmtp({ ...noMail, enabled: true, host: "smtp.example.com", from: "nas@example.com" }, "pw");
    await watcher.runNow();
    nases.a.connected = false;
    await minutes(1);
    expect(ownMail).toHaveLength(1);
    expect(ownMail[0].subject).toMatch(/Attic is not answering/);
    expect(ownMail[0].to).toEqual(["me@example.com"]);
    expect(ownMail[0].text).not.toMatch(/late/);
    await minutes(30);
    expect(ownMail).toHaveLength(1);
  });

  it("falls back to the NAS's mail settings when its own server refuses", async () => {
    // The case before this one left the NAS down, and mailed about it. Its
    // answering again is mailed too, and is not what is being counted here.
    await watcher.runNow();
    nases.a.mail.length = 0;
    settings.setSmtp({ ...noMail, enabled: true, host: "smtp.example.com", from: "nas@example.com" }, null);
    ownMailFails = true;
    nases.a.pools = [{ name: "tank", status: "DEGRADED", healthy: false, size: 100, allocated: 10 }];
    await watcher.runNow();
    expect(ownMail).toHaveLength(0);
    expect(nases.a.mail.map((m) => m.subject)).toEqual(["[Attic] Pool tank is degraded"]);
  });

  it("writes to the console's own list of recipients when it has one", async () => {
    settings.setSmtp(
      { ...noMail, enabled: true, host: "smtp.example.com", from: "nas@example.com", to: ["ops@example.com"] },
      null,
    );
    nases.a.connected = false;
    await watcher.runNow();
    expect(ownMail[0].to).toEqual(["ops@example.com"]);
  });
});

describe("a push that fails and whose cause goes away", () => {
  it("is still delivered, and says it is over", async () => {
    settings.patch({ notify: { ...settings.get().notify, email: false, webhooks: [hook] } });
    await watcher.runNow();
    hookFails = true;
    nases.a.connected = false;
    await minutes(4);
    expect(sent).toHaveLength(0);
    hookFails = false;
    nases.a.connected = true;
    await minutes(1);
    expect(sent.map((s) => s.title)).toEqual(["Attic is not answering"]);
    expect(sent[0].detail).toMatch(/is over now/);
  });
});

describe("two checks at once", () => {
  it("do not send the same notice twice", async () => {
    settings.patch({ notify: { ...settings.get().notify, email: false, webhooks: [hook] } });
    hookDelay = 5_000;
    nases.a.pools = [{ name: "twice", status: "DEGRADED", healthy: false, size: 100, allocated: 10 }];
    // The timer, and somebody pressing "Check now" while it is still sending.
    const first = watcher.runNow();
    const second = watcher.runNow();
    await vi.advanceTimersByTimeAsync(20_000);
    await Promise.all([first, second]);
    expect(sent).toHaveLength(1);
  });

  it("do not bring back a notice that was cleared while it was being sent", async () => {
    settings.patch({ notify: { ...settings.get().notify, email: false, webhooks: [hook] } });
    hookDelay = 5_000;
    hookFails = true;
    nases.a.pools = [{ name: "cleared", status: "DEGRADED", healthy: false, size: 100, allocated: 10 }];
    const run = watcher.runNow();
    await vi.advanceTimersByTimeAsync(1_000);
    settings.clearEvents();
    await vi.advanceTimersByTimeAsync(20_000);
    await run;
    expect(settings.pendingEvents()).toHaveLength(0);
  });
});

describe("a server whose saved key cannot be read", () => {
  it("is reported, and does not stop the others being watched", async () => {
    active = conns.slice();
    unreadable = new Set(["a"]);
    nases.b.pools = [{ name: "cellar", status: "DEGRADED", healthy: false, size: 100, allocated: 10 }];
    await watcher.runNow();
    const titles = settings.allEvents().map((e) => e.title);
    expect(titles).toContain("Attic: the saved API key cannot be read");
    expect(titles).toContain("Pool cellar is degraded");
  });
});

describe("app updates", () => {
  it("are announced again when a newer version comes out for the same app", async () => {
    settings.patch({ notify: { ...settings.get().notify, email: false, webhooks: [hook] } });
    nases.a.apps = [{ name: "plex", state: "RUNNING", upgrade_available: true, latest_version: "1.1" }];
    await minutes(2);
    expect(sent.filter((s) => /can be updated/.test(s.title))).toHaveLength(1);
    // Updated…
    nases.a.apps = [{ name: "plex", state: "RUNNING", upgrade_available: false }];
    await minutes(1);
    expect(settings.allEvents().filter((e) => e.category === "update")).toHaveLength(0);
    // …and later another one is published.
    nases.a.apps = [{ name: "plex", state: "RUNNING", upgrade_available: true, latest_version: "1.2" }];
    await minutes(1);
    expect(sent.filter((s) => /can be updated/.test(s.title))).toHaveLength(2);
  });

  it("are one notice at a time, not one per change in the set", async () => {
    nases.a.apps = [{ name: "plex", state: "RUNNING", upgrade_available: true, latest_version: "1.1" }];
    await minutes(1);
    nases.a.apps.push({ name: "jellyfin", state: "RUNNING", upgrade_available: true, latest_version: "9" });
    await minutes(1);
    const updates = settings.allEvents().filter((e) => e.category === "update");
    expect(updates).toHaveLength(1);
    expect(updates[0].detail).toBe("jellyfin, plex");
  });
});

describe("an app restarted from the console", () => {
  beforeEach(() => settings.patch({ notify: { ...settings.get().notify, email: false, webhooks: [hook] } }));

  it("is reported if it is still down when the ten minutes are over", async () => {
    nases.a.apps = [{ name: "plex", state: "RUNNING" }];
    await watcher.runNow();
    watcher.expectAppChange("a", "plex");
    nases.a.apps = [{ name: "plex", state: "CRASHED" }];
    await minutes(9);
    expect(sent).toHaveLength(0);
    await minutes(3);
    expect(sent.map((s) => s.title)).toEqual(["plex has not come back"]);
  });

  it("is not reported if it came back in time", async () => {
    nases.a.apps = [{ name: "plex", state: "RUNNING" }];
    await watcher.runNow();
    watcher.expectAppChange("a", "plex");
    nases.a.apps = [{ name: "plex", state: "DEPLOYING" }];
    await minutes(4);
    nases.a.apps = [{ name: "plex", state: "RUNNING" }];
    await minutes(20);
    expect(sent).toHaveLength(0);
  });

  it("is never reported when it was stopped on purpose", async () => {
    nases.a.apps = [{ name: "plex", state: "RUNNING" }];
    await watcher.runNow();
    watcher.expectAppChange("a", "plex", Date.now(), true);
    nases.a.apps = [{ name: "plex", state: "STOPPED" }];
    await minutes(30);
    expect(sent).toHaveLength(0);
  });
});

describe("the weekly summary", () => {
  beforeEach(() => {
    settings.markDigestSent(0);
    settings.patch({
      notify: { ...settings.get().notify, email: false, webhooks: [{ ...hook, level: "bad" as const }] },
    });
  });

  it("is not sent unless asked for", async () => {
    await minutes(3);
    expect(sent).toHaveLength(0);
  });

  it("goes out once a week, to every channel, saying how things are", async () => {
    settings.patch({ notify: { ...settings.get().notify, digest: "weekly" } });
    nases.a.pools = [{ name: "tank", status: "ONLINE", healthy: true, size: 4 * 1024 ** 4, allocated: 1024 ** 4 }];
    nases.a.apps = [
      { name: "plex", state: "RUNNING" },
      { name: "immich", state: "STOPPED" },
    ];
    await minutes(2);
    // The webhook only asks for "bad", and still gets what was asked for by name.
    expect(sent).toHaveLength(1);
    expect(sent[0].title).toBe("Weekly summary: all well");
    expect(sent[0].detail).toMatch(
      /Attic: pool tank healthy, 25% full \(3\.0 TiB free\); 1 drive; 1 of 2 apps running\./,
    );

    await minutes(60);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(7 * 24 * 60 * MINUTE);
    await watcher.runNow();
    expect(sent).toHaveLength(2);
  });

  it("counts what needs looking at", async () => {
    active = conns.slice();
    nases.b.connected = false;
    nases.a.pools = [{ name: "tank", status: "DEGRADED", healthy: false, size: 100, allocated: 95 }];
    await watcher.runNow();
    const text = watcher.digestText();
    expect(text.problems).toBe(2);
    expect(text.title).toBe("Weekly summary: 2 things to look at");
    expect(text.detail).toMatch(/Basement: not answering\./);
    expect(text.detail).toMatch(/pool tank degraded, 95% full/);
  });
});
