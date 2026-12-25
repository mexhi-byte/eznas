import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The watcher, against a NAS and a webhook that do what the test says.
 *
 * Every case here is a way a notification used to be lost, or sent when it
 * should not have been: a delivery that failed once, mail routed through the
 * server that was down, a cleared list coming back, a drive that could only
 * ever warn once, and the console announcing its own actions.
 */

const dir = mkdtempSync(join(tmpdir(), "eznas-watch-"));
process.env.SETTINGS_FILE = join(dir, "settings.json");
process.env.EVENTS_FILE = join(dir, "events.json");
process.env.DATA_DIR = dir;

interface FakeNas {
  connected: boolean;
  lastError: string | null;
  pools: unknown[];
  apps: Array<{ name: string; state: string }>;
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
          return { used: [], unused: [] };
        case "pool.query":
          return nas.pools;
        case "disk.temperatures":
          return {};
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

vi.mock("../server/store.js", () => ({
  locked: () => false,
  keyExpiryNotices: () => [],
  all: () => active,
  get: () => active[0],
  clientFor: (c: { id: string }) => nases[c.id],
  encrypt: (s: string) => s,
  decrypt: (s: string) => s,
}));

const sent: Array<{ hook: string; title: string }> = [];
let hookFails = false;
vi.mock("../server/webhooks.js", () => ({
  deliver: async (hook: { id: string }, p: { title: string }) => {
    if (hookFails) throw new Error("timed out");
    sent.push({ hook: hook.id, title: p.title });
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

const pool = (errors: number, healthy = true) => ({
  name: "tank",
  status: healthy ? "ONLINE" : "DEGRADED",
  healthy,
  size: 100,
  allocated: 10,
  topology: {
    data: [{ children: [{ disk: "sda", stats: { read_errors: errors, write_errors: 0, checksum_errors: 0 } }] }],
  },
});

const titles = () => settings.allEvents().map((e) => e.title);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-12T10:00:00Z") });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  active = conns.slice(0, 1);
  nases.a = fakeNas();
  nases.b = fakeNas();
  sent.length = 0;
  hookFails = false;
  settings.clearEvents();
  for (const e of [...settings.pendingEvents()]) settings.setPending(e.id, null);
  settings.patch({
    notify: { ...settings.get().notify, email: false, recipients: [], emailLevel: "info", webhooks: [hook] },
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A fresh key each test, so one test's standing conditions are not another's. */
let n = 0;
const degrade = () => {
  const name = `pool${++n}`;
  nases.a.pools = [{ ...pool(0, false), name }];
  return `Pool ${name} is degraded`;
};

describe("a delivery that fails", () => {
  it("is tried again on a later check instead of being lost", async () => {
    const title = degrade();
    hookFails = true;
    await watcher.runNow();
    expect(sent).toEqual([]);
    expect(settings.pendingEvents()).toHaveLength(1);

    hookFails = false;
    vi.advanceTimersByTime(61_000);
    await watcher.runNow();
    expect(sent).toEqual([{ hook: "h1", title }]);
    expect(settings.pendingEvents()).toEqual([]);
  });

  it("is sent once when it works the first time", async () => {
    const title = degrade();
    await watcher.runNow();
    vi.advanceTimersByTime(61_000);
    await watcher.runNow();
    await watcher.runNow();
    expect(sent).toEqual([{ hook: "h1", title }]);
  });

  it("is retried less and less often, and not after a day", async () => {
    degrade();
    hookFails = true;
    await watcher.runNow();
    const first = settings.pendingEvents()[0].pending!;
    vi.advanceTimersByTime(61_000);
    await watcher.runNow();
    const second = settings.pendingEvents()[0].pending!;
    expect(second.tries).toBe(first.tries + 1);
    expect(second.nextAt - Date.now()).toBeGreaterThan(first.nextAt - (Date.now() - 61_000));

    // Not due yet: nothing is attempted.
    await watcher.runNow();
    expect(settings.pendingEvents()[0].pending!.tries).toBe(second.tries);

    vi.advanceTimersByTime(25 * 60 * 60 * 1000);
    hookFails = false;
    await watcher.runNow();
    expect(settings.pendingEvents()).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("still goes out if the condition clears before it could be delivered", async () => {
    const title = degrade();
    hookFails = true;
    await watcher.runNow();

    hookFails = false;
    nases.a.pools = [];
    (nases.a.pools as unknown[]).push({ ...pool(0, true), name: title.split(" ")[1] });
    vi.advanceTimersByTime(61_000);
    await watcher.runNow();
    expect(sent).toEqual([{ hook: "h1", title }]);
  });

  it("is not owed to a webhook that has since been removed", async () => {
    degrade();
    hookFails = true;
    await watcher.runNow();
    settings.patch({ notify: { ...settings.get().notify, webhooks: [] } });
    hookFails = false;
    vi.advanceTimersByTime(61_000);
    await watcher.runNow();
    expect(sent).toEqual([]);
    expect(settings.pendingEvents()).toEqual([]);
  });
});

describe("mail about a NAS that is not answering", () => {
  beforeEach(() => {
    settings.patch({
      notify: { ...settings.get().notify, email: true, recipients: ["home@example.invalid"], webhooks: [] },
    });
  });

  it("goes through another server that is", async () => {
    active = conns;
    nases.a.connected = false;
    await watcher.runNow();
    expect(nases.a.mail).toEqual([]);
    expect(nases.b.mail).toHaveLength(1);
    expect(nases.b.mail[0].subject).toBe("[Attic] Attic is not answering");
    expect(nases.b.mail[0].text).toContain("Sent through Basement");
  });

  it("waits when there is no other, and is sent late once the NAS is back", async () => {
    // Answering first, so that "not answering" is news rather than something
    // an earlier case already reported and cleared from view. That earlier
    // outage was mailed about, so its ending is too — and is not this case's.
    await watcher.runNow();
    nases.a.mail.length = 0;
    nases.a.connected = false;
    await watcher.runNow();
    expect(nases.a.mail).toEqual([]);
    expect(settings.pendingEvents()).toHaveLength(1);

    nases.a.connected = true;
    vi.advanceTimersByTime(20 * 60 * 1000);
    await watcher.runNow();
    expect(nases.a.mail).toHaveLength(1);
    expect(nases.a.mail[0].subject).toBe("[Attic] Attic is not answering");
    expect(nases.a.mail[0].text).toContain("This message is late");
    // Dated when it happened, not when the mail finally went.
    expect(nases.a.mail[0].text).toContain(new Date("2026-12-12T10:00:00Z").toLocaleString());
  });

  it("is retried when the mail server refuses it", async () => {
    const title = degrade();
    nases.a.mailFails = true;
    await watcher.runNow();
    expect(settings.allEvents().find((e) => e.title === title)?.emailed).toBe(false);

    nases.a.mailFails = false;
    vi.advanceTimersByTime(61_000);
    await watcher.runNow();
    expect(nases.a.mail.map((m) => m.subject)).toEqual([`[Attic] ${title}`]);
    expect(settings.allEvents().find((e) => e.title === title)?.emailed).toBe(true);
  });
});

describe("clearing the list", () => {
  it("does not send every standing condition again", async () => {
    const title = degrade();
    await watcher.runNow();
    expect(titles()).toContain(title);

    settings.clearEvents();
    expect(settings.allEvents()).toEqual([]);

    vi.advanceTimersByTime(61_000);
    await watcher.runNow();
    expect(settings.allEvents()).toEqual([]);
    expect(sent).toEqual([{ hook: "h1", title }]);
  });

  it("still reports the condition if it goes away and comes back", async () => {
    const title = degrade();
    const name = title.split(" ")[1];
    await watcher.runNow();
    settings.clearEvents();

    nases.a.pools = [{ ...pool(0, true), name }];
    await watcher.runNow();
    nases.a.pools = [{ ...pool(0, false), name }];
    await watcher.runNow();
    expect(titles()).toEqual([title]);
    expect(sent).toHaveLength(2);
  });

  it("cancels what was still waiting to be delivered", async () => {
    degrade();
    hookFails = true;
    await watcher.runNow();
    settings.clearEvents();
    hookFails = false;
    vi.advanceTimersByTime(61_000);
    await watcher.runNow();
    expect(sent).toEqual([]);
  });
});

describe("errors on a pool member", () => {
  it("are reported again after the counters went back to zero", async () => {
    nases.a.pools = [pool(3)];
    await watcher.runNow();
    await watcher.runNow();
    expect(sent.filter((s) => s.title.includes("sda"))).toHaveLength(1);

    nases.a.pools = [pool(0)];
    await watcher.runNow();
    expect(titles().filter((t) => t.includes("sda"))).toEqual([]);

    nases.a.pools = [pool(1)];
    await watcher.runNow();
    expect(sent.filter((s) => s.title.includes("sda"))).toHaveLength(2);
  });
});

describe("an app that stops", () => {
  const stopped = () => sent.filter((s) => s.title.endsWith("stopped")).map((s) => s.title);

  it("is reported when nobody here asked for it", async () => {
    nases.a.apps = [{ name: "jellyfin", state: "RUNNING" }];
    await watcher.runNow();
    nases.a.apps = [{ name: "jellyfin", state: "CRASHED" }];
    await watcher.runNow();
    expect(stopped()).toEqual(["jellyfin stopped"]);
  });

  it("is not reported when it was stopped from the console", async () => {
    nases.a.apps = [{ name: "immich", state: "RUNNING" }];
    await watcher.runNow();
    watcher.expectAppChange("a", "immich");
    nases.a.apps = [{ name: "immich", state: "STOPPED" }];
    await watcher.runNow();
    await watcher.runNow();
    expect(stopped()).toEqual([]);
  });

  it("is not reported while an update asked for here redeploys it", async () => {
    nases.a.apps = [{ name: "paperless", state: "RUNNING" }];
    await watcher.runNow();
    watcher.expectAppChange("a", "paperless");
    // A check lands before the NAS has started on it, then during.
    await watcher.runNow();
    nases.a.apps = [{ name: "paperless", state: "DEPLOYING" }];
    await watcher.runNow();
    nases.a.apps = [{ name: "paperless", state: "RUNNING" }];
    await watcher.runNow();
    expect(stopped()).toEqual([]);
  });

  it("is reported again once that is long past", async () => {
    nases.a.apps = [{ name: "nextcloud", state: "RUNNING" }];
    await watcher.runNow();
    watcher.expectAppChange("a", "nextcloud");
    vi.advanceTimersByTime(11 * 60 * 1000);
    nases.a.apps = [{ name: "nextcloud", state: "CRASHED" }];
    await watcher.runNow();
    expect(stopped()).toEqual(["nextcloud stopped"]);
  });

  it("only excuses the app that was named, on the server it is on", async () => {
    nases.a.apps = [{ name: "sonarr", state: "RUNNING" }];
    await watcher.runNow();
    watcher.expectAppChange("b", "sonarr");
    watcher.expectAppChange("a", "radarr");
    nases.a.apps = [{ name: "sonarr", state: "STOPPED" }];
    await watcher.runNow();
    expect(stopped()).toEqual(["sonarr stopped"]);
  });
});
