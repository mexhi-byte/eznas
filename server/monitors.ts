import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as store from "./store.js";
import * as settings from "./settings.js";
import type { TrueNas } from "./truenas.js";
import * as webhooks from "./webhooks.js";
import * as selfUpdate from "./self-update.js";
import * as smtp from "./smtp.js";
import { VERSION } from "./version.js";
import { recordUsage } from "./forecast.js";
import { dataDir, writeState } from "./paths.js";

/**
 * What the console watches, on its own behalf.
 *
 * TrueNAS raises alerts, and this console shows them — but it stays quiet
 * about a good deal that matters in a house rather than a datacentre. It says
 * nothing when an app falls over, nothing when a drive that was never in a
 * pool disappears, nothing when a pool crosses the capacity line *you* care
 * about rather than the one it ships with, and nothing when the NAS becomes
 * unreachable, because by then it cannot tell you anything at all.
 *
 * Each check produces a stable key, and a key that is already sitting in the
 * list is not raised again. That is the difference between a notification and
 * a nuisance: a pool at 91% is one notice, not one every thirty seconds until
 * somebody deletes a film. When the condition clears, the key is dropped, so
 * the next occurrence is reported afresh.
 */

interface Known {
  name: string;
  model: string;
  size: number;
  serial: string;
  pool: string | null;
}

interface PoolRow {
  name: string;
  status: string;
  healthy: boolean;
  size: number;
  allocated: number;
  scan?: { function?: string; state?: string; errors?: number; end_time?: { $date: number } } | null;
  topology?: Record<string, VdevNode[]>;
}
interface VdevNode {
  guid?: string;
  disk?: string | null;
  device?: string | null;
  status?: string;
  children?: VdevNode[];
  stats?: { read_errors?: number; write_errors?: number; checksum_errors?: number };
}
interface AppRow {
  name: string;
  state: string;
  upgrade_available?: boolean;
  version?: string;
  latest_version?: string;
}

/** Per connection, because two NASes have their own sets of everything. */
const lastDisks = new Map<string, Map<string, Known>>();
const lastAppState = new Map<string, Map<string, string>>();
const lastScrubEnd = new Map<string, Map<string, number>>();

const shape = (d: Record<string, unknown>): Known => ({
  name: String(d.name),
  model: String(d.model ?? ""),
  size: Number(d.size ?? 0),
  serial: String(d.serial ?? ""),
  pool: (d.imported_zpool as string) ?? null,
});

/* ----------------------------------------- changes the console made itself */

/**
 * How long a stop, restart or update asked for from this console is taken to
 * explain an app not running. Long enough for an image pull on a slow line;
 * an app still down after it is worth saying something about.
 */
const EXPECTED_FOR = 10 * 60 * 1000;
const expectedAppChange = new Map<string, { until: number; stays: boolean }>();
/** Apps seen going down inside that window, to be looked at again once it is over. */
const excusedDown = new Map<string, number>();

/**
 * Somebody is about to stop, restart, update or reconfigure this app from the
 * console. "The app stopped" is then not news to them: they are looking at
 * the button they pressed.
 *
 * `stays` is for a plain Stop: the app is meant to remain stopped, so it is
 * never reported. Without it the app is expected back, and one that is still
 * down when the ten minutes are over is reported then.
 */
export function expectAppChange(connId: string, app: string, now = Date.now(), stays = false): void {
  expectedAppChange.set(`${connId}\n${app}`, { until: now + EXPECTED_FOR, stays });
}

function appChangeExpected(connId: string, app: string, now = Date.now()): { stays: boolean } | null {
  const key = `${connId}\n${app}`;
  const expected = expectedAppChange.get(key);
  if (expected === undefined) return null;
  if (now <= expected.until) return { stays: expected.stays };
  expectedAppChange.delete(key);
  return null;
}

/**
 * How long a restart or shutdown asked for from this console is taken to
 * explain the NAS not answering. A restart is back well inside it; one that
 * is not is worth saying something about.
 */
const OUTAGE_EXPECTED_FOR = 5 * 60 * 1000;
const expectedOutage = new Map<string, { until: number; stays: boolean }>();
/** When each server was first found not answering, for saying how long it lasted. */
const downSince = new Map<string, number>();

/**
 * Somebody is about to restart or shut down this NAS from the console. "It
 * is not answering" is then not news to them: they asked for it.
 *
 * `stays` is for a shutdown: the NAS is meant to remain off, so it is not
 * reported however long that lasts. A restart is expected back, and one that
 * is still not answering when the five minutes are over is reported then.
 */
export function expectOutage(connId: string, now = Date.now(), stays = false): void {
  expectedOutage.set(connId, { until: now + OUTAGE_EXPECTED_FOR, stays });
}

function outageExpected(connId: string, now = Date.now()): boolean {
  const expected = expectedOutage.get(connId);
  if (expected === undefined) return false;
  if (expected.stays || now <= expected.until) return true;
  expectedOutage.delete(connId);
  return false;
}

/* ------------------------------------------ the drive behind each member */

/**
 * What a pool member was, the last time it could be read.
 *
 * A member that fails or is pulled stays in the pool under its guid, but the
 * NAS no longer says which drive that was: no device, no model, no serial.
 * That is the one moment somebody needs them — standing at the chassis,
 * deciding which drive to take out. The checks see every member while it is
 * healthy, so the answer is written down then, and kept for as long as the
 * member is part of the pool.
 */
export interface MemberFacts {
  device: string;
  model: string;
  serial: string;
  size: number;
  /** When the member was last seen with this drive behind it. */
  at: number;
}

// Beside the other state, and moved with it by DATA_DIR. No variable of its
// own: it is rebuilt by the next check, so nobody needs to place it.
const MEMBERS_FILE = join(dataDir(), "members.json");
let members: Record<string, MemberFacts> | null = null;
const memberKey = (connId: string, pool: string, guid: string): string => `${connId}/${pool}/${guid}`;

function knownMembers(): Record<string, MemberFacts> {
  if (members) return members;
  members = {};
  if (existsSync(MEMBERS_FILE)) {
    try {
      const raw = JSON.parse(readFileSync(MEMBERS_FILE, "utf8")) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) members = raw as Record<string, MemberFacts>;
    } catch {
      // Unreadable: started again. Every member that can still be read is
      // written down afresh by the next check.
    }
  }
  return members;
}

/** The drive last seen behind a pool member, or null when it never was. */
export function lastSeenMember(connId: string, pool: string, guid: string): MemberFacts | null {
  return knownMembers()[memberKey(connId, pool, guid)] ?? null;
}

/** Often enough for "last seen" to be about right; not a write every minute. */
const MEMBER_REFRESH = 60 * 60 * 1000;

async function rememberMembers(conn: store.Connection, nas: TrueNas, pools: PoolRow[]): Promise<void> {
  // The disk check has just read every drive. Asked again only when that
  // check is switched off and so has nothing to lend.
  let disks = settings.get().notify.watchDisks ? [...(lastDisks.get(conn.id)?.values() ?? [])] : [];
  if (!disks.length) {
    const details = await nas.call<{ used?: Array<Record<string, unknown>>; unused?: Array<Record<string, unknown>> }>(
      "disk.details",
      [],
      8000,
    );
    disks = [...(details.used ?? []), ...(details.unused ?? [])].map(shape);
  }
  const byName = new Map(disks.map((d) => [d.name, d]));

  const known = knownMembers();
  const now = Date.now();
  let changed = false;
  for (const p of pools) {
    const inPool = new Set<string>();
    const walk = (node: VdevNode): void => {
      const kids = node.children ?? [];
      if (!kids.length && node.guid) {
        const key = memberKey(conn.id, p.name, node.guid);
        inPool.add(key);
        // No drive behind it now: what was written down is all there is.
        const d = node.disk ? byName.get(node.disk) : undefined;
        if (d) {
          const was = known[key];
          const same =
            was && was.device === d.name && was.model === d.model && was.serial === d.serial && was.size === d.size;
          if (!same || now - was.at > MEMBER_REFRESH) {
            known[key] = { device: d.name, model: d.model, serial: d.serial, size: d.size, at: now };
            changed = true;
          }
        }
      }
      for (const c of kids) walk(c);
    };
    for (const vdevs of Object.values(p.topology ?? {})) for (const vdev of vdevs ?? []) walk(vdev);

    // A member that has been replaced is gone from the pool, and so from
    // here. Only for a pool that answered: one that is not listed — still
    // importing after a restart, say — keeps what is known about it, because
    // that is exactly when a drive turns out to be missing.
    const prefix = memberKey(conn.id, p.name, "");
    for (const key of Object.keys(known)) {
      if (key.startsWith(prefix) && !inPool.has(key)) {
        delete known[key];
        changed = true;
      }
    }
  }
  if (changed) writeState(MEMBERS_FILE, JSON.stringify(known, null, 2));
}

/** The client for a connection, or null when its stored key cannot be read. */
function clientOrNull(conn: store.Connection): TrueNas | null {
  try {
    return store.clientFor(conn);
  } catch {
    return null;
  }
}
const isConnected = (conn: store.Connection): boolean => clientOrNull(conn)?.connected === true;

/* --------------------------------------------------------------- raising */

// Rank so "only tell me about problems" is a setting rather than an
// all-or-nothing switch.
const rank = { info: 0, warn: 1, bad: 2 };

/** Stop trying after a day: by then the news is old and the channel is broken. */
const GIVE_UP_AFTER = 24 * 60 * 60 * 1000;
/** A minute, then two, four … up to an hour between attempts. */
const retryDelay = (tries: number): number => Math.min(60_000 * 2 ** Math.max(0, tries - 1), 60 * 60 * 1000);

/**
 * The server to send a notice's mail through.
 *
 * Mail goes out through a NAS's own SMTP settings. The NAS the notice is
 * about is the obvious one — unless it is not answering, which for "this NAS
 * is not answering" is always. That mail used to be handed to the dead NAS,
 * fail, and be logged where nobody looks. Another connected server will do;
 * with none, the mail waits and is sent, marked as late, when one is back.
 */
function mailRoute(conn: store.Connection | undefined): store.Connection | null {
  if (conn && isConnected(conn)) return conn;
  return store.all().find((c) => isConnected(c)) ?? null;
}

/**
 * Send one mail, by the best route there is.
 *
 * The console's own mail server first, when it has one: it does not depend on
 * any NAS being up, which is the whole reason it exists. A NAS's mail
 * settings are the fallback, and the only route on an install that never set
 * the console's own up.
 */
async function sendMail(
  subject: string,
  text: string,
  about: store.Connection | undefined,
): Promise<{ sent: boolean; via: string | null }> {
  const to = settings.mailRecipients();
  if (!to.length) return { sent: true, via: null };
  const own = settings.smtpConfig();
  if (own) {
    try {
      await smtp.send(own, { to, subject, text });
      return { sent: true, via: "the console's own mail server" };
    } catch (e) {
      console.error("[watch] the console's mail server refused:", e instanceof Error ? e.message : e);
    }
  }
  const via = mailRoute(about);
  if (!via) {
    console.error("[watch] could not send mail: no connected server to send it through; will try again");
    return { sent: false, via: null };
  }
  try {
    await store
      .clientFor(via)
      .call(
        "mail.send",
        [{ subject, text: text + (via.id !== about?.id ? `\nSent through ${via.name}.` : ""), to }],
        20_000,
      );
    return { sent: true, via: via.name };
  } catch (e) {
    console.error("[watch] could not send mail:", e instanceof Error ? e.message : e);
    return { sent: false, via: null };
  }
}

/**
 * Try everything a notice is still owed, and keep what failed for next time.
 *
 * A webhook that timed out once used to lose that notification for good: the
 * failure was logged and the notice was already in the list, so it was never
 * raised again. What is owed is now written down with the notice and tried
 * again on later checks, less and less often, for a day.
 */
async function attemptDelivery(notice: settings.Notice, now = Date.now()): Promise<void> {
  const owed = notice.pending;
  if (!owed) return;
  const cfg = settings.get().notify;
  const payload = {
    level: notice.level,
    title: notice.title,
    // Late and already over: say so, or a push about a NAS that is answering
    // again reads as if it had just gone down.
    detail: notice.resolvedAt
      ? `${notice.detail} (This is late — it was at ${new Date(notice.at).toLocaleString()} and is over now.)`
      : notice.detail,
    server: notice.server,
    category: notice.category,
  };

  // Push first: it is the one somebody will actually see tonight, and it must
  // not be held up by an SMTP server that is slow or misconfigured.
  const hooksLeft: string[] = [];
  for (const id of owed.hooks) {
    const hook = (cfg.webhooks ?? []).find((h) => h.id === id);
    // Removed or switched off since: nothing is owed to it any more.
    if (!hook || !hook.enabled) continue;
    try {
      await webhooks.deliver(hook, payload, cfg.greetName || undefined);
    } catch (e) {
      // One dead webhook must not stop the others, or the email.
      console.error(`[watch] webhook ${hook.kind} failed:`, e instanceof Error ? e.message : e);
      hooksLeft.push(id);
    }
  }

  let emailLeft = owed.email && cfg.email && settings.mailRecipients().length > 0;
  if (emailLeft) {
    const conn = store.all().find((c) => c.id === owed.conn);
    const late = now - notice.at > 5 * 60 * 1000;
    const about = conn?.name ?? notice.server;
    const { sent } = await sendMail(
      `[${notice.server}] ${notice.title}`,
      `${notice.title}\n\n${notice.detail}\n\nSeen on ${about} at ${new Date(notice.at).toLocaleString()}.` +
        (late ? "\n\nThis message is late: it could not be sent at the time." : "") +
        (notice.resolvedAt
          ? `\nIt was over by ${new Date(notice.resolvedAt).toLocaleString()} — this is for the record.`
          : ""),
      conn,
    );
    if (sent) {
      settings.markEmailed(notice.id);
      emailLeft = false;
    }
  }

  /*
   * Cleared from the list while this was on its way out. Writing what is
   * still owed back now would undo that: the person asked for it not to
   * arrive, and it would be retried for a day.
   */
  if (!settings.eventById(notice.id)?.pending) return;

  if (!hooksLeft.length && !emailLeft) {
    settings.setPending(notice.id, null);
    return;
  }
  const tries = owed.tries + 1;
  settings.setPending(notice.id, {
    conn: owed.conn,
    hooks: hooksLeft,
    email: emailLeft,
    tries,
    nextAt: now + retryDelay(tries),
  });
}

/** Deliveries that failed earlier and are due another attempt. */
async function retryPending(now = Date.now()): Promise<void> {
  for (const notice of settings.pendingEvents()) {
    const owed = notice.pending!;
    if (now - notice.at > GIVE_UP_AFTER) {
      console.error(`[watch] gave up delivering "${notice.title}" after a day of trying`);
      settings.setPending(notice.id, null);
      continue;
    }
    if (now < owed.nextAt) continue;
    // An outage notice for a NAS that is answering again is left for the
    // check below, which marks it as over and sends it saying so. Sent from
    // here it would say the NAS is down, a moment before the all-clear.
    const about = store.all().find((c) => c.id === owed.conn);
    if (about && notice.key === `nas:unreachable:${about.id}` && isConnected(about)) continue;
    await attemptDelivery(notice, now);
  }
}

/** The channels a notice of this level goes to, as they are set now. */
function channelsFor(level: settings.NoticeLevel, everyChannel = false): { hooks: string[]; email: boolean } {
  const cfg = settings.get().notify;
  return {
    hooks: (cfg.webhooks ?? [])
      .filter((h) => h.enabled && (everyChannel || rank[level] >= rank[h.level]))
      .map((h) => h.id),
    email: cfg.email && settings.mailRecipients().length > 0 && (everyChannel || rank[level] >= rank[cfg.emailLevel]),
  };
}

async function raise(
  conn: store.Connection,
  n: {
    level: settings.NoticeLevel;
    category: string;
    key: string;
    title: string;
    detail: string;
    /** Overrides the server name, for a notice that is not about a NAS. */
    server?: string;
  },
  /** Send to every channel that is switched on, whatever level it asks for. The weekly summary was asked for by name. */
  everyChannel = false,
  /** Exactly these channels, whatever the level would have chosen. For the all-clear, which follows its outage. */
  to?: { hooks: string[]; email: boolean },
): Promise<void> {
  if (settings.hasActive(n.key)) return;
  const notice = settings.addEvent({ ...n, server: n.server ?? conn.name });
  console.log(`[watch] ${conn.name}: ${n.title}`);

  const { hooks, email } = to ?? channelsFor(n.level, everyChannel);
  if (!hooks.length && !email) return;

  // Written down as owed before the first attempt, so a failure — or the
  // console stopping halfway through — leaves something to try again from.
  const pending = { conn: conn.id, hooks, email, tries: 0, nextAt: 0 };
  settings.setPending(notice.id, pending);
  await attemptDelivery({ ...notice, pending });
}

/**
 * A condition that has gone away: forget it so a recurrence is reported.
 *
 * What it was still owed is sent now rather than dropped. This is the moment
 * a NAS that was down has just come back — the first moment its mail can go
 * anywhere — and waiting for the retry timer meant the notice was deleted
 * before the timer came round, on every outage of any length.
 */
async function clear(key: string): Promise<void> {
  for (const owed of settings.resolveKey(key)) {
    try {
      await attemptDelivery(owed);
    } catch (e) {
      console.error("[watch] delivering a late notice:", e instanceof Error ? e.message : e);
    }
  }
}

/** "12 minutes", "about 3 hours": as exact as anybody reading it needs. */
function lasted(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `about ${hours} hours`;
  return `about ${Math.round(hours / 24)} days`;
}

/**
 * The all-clear: a NAS that was reported as not answering is answering again.
 *
 * An outage notice used to be the last word on the subject. Whoever got it
 * had to open the console to learn whether the NAS was still down, and a mail
 * saying it was sat in the inbox looking current for good.
 *
 * It goes where the outage notice went — to a channel that only takes
 * problems too, since that channel was told of this one — and not where the
 * outage notice has still not arrived. That copy is about to be delivered
 * late, saying in so many words that it is over; a second message to say so
 * again would be one too many.
 */
async function answeringAgain(
  conn: store.Connection,
  since: number,
  stillOwed: settings.PendingDelivery | undefined,
): Promise<void> {
  const told = channelsFor("bad");
  const to = {
    hooks: told.hooks.filter((id) => !stillOwed?.hooks.includes(id)),
    email: told.email && !stillOwed?.email,
  };
  // Nobody heard about it in time, so the late notice is the whole story.
  if (stillOwed && !to.hooks.length && !to.email) return;
  const now = Date.now();
  await raise(
    conn,
    {
      level: "info",
      category: "reachability",
      // Stamped, so the next outage has an all-clear of its own.
      key: `nas:back:${conn.id}:${now}`,
      title: `${conn.name} is answering again`,
      detail: `It was unreachable for ${lasted(now - since)}.`,
    },
    false,
    to,
  );
}

/* --------------------------------------------------------------- checks */

async function checkDisks(conn: store.Connection, nas: TrueNas): Promise<void> {
  if (!settings.get().notify.watchDisks) return;
  const details = await nas.call<{ used?: Array<Record<string, unknown>>; unused?: Array<Record<string, unknown>> }>(
    "disk.details",
    [],
    8000,
  );

  const now = new Map<string, Known>();
  for (const d of [...(details.used ?? []), ...(details.unused ?? [])]) {
    const k = shape(d);
    // Keyed by serial where there is one: a drive that comes back under a
    // different device name is the same physical disk, and reporting that as
    // remove-plus-add would be noise.
    now.set(k.serial || k.name, k);
  }

  const before = lastDisks.get(conn.id);
  lastDisks.set(conn.id, now);
  snapshotFor(conn.id).disks = now.size;
  // The first poll after a restart establishes the baseline; treating it as
  // "everything just appeared" would fire an event per disk on every deploy.
  if (!before) return;

  const gb = (n: number) => `${(n / 1024 ** 3).toFixed(0)} GB`;
  for (const [key, d] of before) {
    if (now.has(key)) continue;
    await raise(conn, {
      level: d.pool ? "bad" : "warn",
      category: "disk",
      key: `disk:removed:${key}`,
      title: `Disk removed: ${d.name}`,
      detail:
        `${d.model || "unknown model"} · ${gb(d.size)} · serial ${d.serial || "unknown"}` +
        (d.pool ? `. This disk was part of pool "${d.pool}" — check that pool now.` : ". It was not part of a pool."),
    });
  }
  for (const [key, d] of now) {
    if (before.has(key)) continue;
    await clear(`disk:removed:${key}`);
    await raise(conn, {
      level: "info",
      category: "disk",
      key: `disk:added:${key}:${Date.now()}`,
      title: `New disk: ${d.name}`,
      detail: `${d.model || "unknown model"} · ${gb(d.size)} · serial ${d.serial || "unknown"}.`,
    });
  }
}

async function checkPools(conn: store.Connection, nas: TrueNas): Promise<void> {
  const cfg = settings.get().notify.watch;
  const pools = await nas.call<PoolRow[]>("pool.query", [], 10_000);
  const errorsIn = (node: VdevNode): number =>
    (node.stats?.read_errors ?? 0) +
    (node.stats?.write_errors ?? 0) +
    (node.stats?.checksum_errors ?? 0) +
    (node.children ?? []).reduce((sum, c) => sum + errorsIn(c), 0);
  // A sample of how full each pool is, for the forecast. Taken here because
  // this runs whether or not anybody has the console open; taken only when a
  // page was read, a NAS nobody visited for a month had no trend to show.
  try {
    for (const p of pools) recordUsage(`${conn.id}:${p.name}`, p.allocated, p.size, Date.now());
  } catch (e) {
    console.error(`[forecast] could not record pool usage: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Which drive is behind each member, for the day one of them is not.
  try {
    await rememberMembers(conn, nas, pools);
  } catch (e) {
    console.error(`[watch] could not note the pool's drives: ${e instanceof Error ? e.message : String(e)}`);
  }
  snapshotFor(conn.id).pools = pools.map((p) => ({
    name: p.name,
    status: p.status,
    healthy: p.healthy,
    percent: p.size ? (p.allocated / p.size) * 100 : 0,
    freeBytes: Math.max(0, p.size - p.allocated),
    errors: Object.values(p.topology ?? {}).reduce(
      (sum, vdevs) => sum + (vdevs ?? []).reduce((s2, v) => s2 + errorsIn(v), 0),
      0,
    ),
  }));

  for (const p of pools) {
    /* --- health --- */
    if (cfg.poolHealth) {
      const key = `pool:health:${p.name}`;
      if (!p.healthy || p.status !== "ONLINE") {
        await raise(conn, {
          level: "bad",
          category: "pool",
          key,
          title: `Pool ${p.name} is ${p.status.toLowerCase()}`,
          detail: `ZFS no longer reports this pool as healthy. Open the drive array map to see which member is at fault.`,
        });
      } else {
        await clear(key);
      }
    }

    /* --- how full --- */
    if (cfg.capacity && p.size) {
      const pct = (p.allocated / p.size) * 100;
      const key = `pool:full:${p.name}`;
      if (pct >= cfg.capacityPercent) {
        await raise(conn, {
          level: pct >= 95 ? "bad" : "warn",
          category: "capacity",
          key,
          title: `Pool ${p.name} is ${pct.toFixed(0)}% full`,
          detail:
            `${((p.size - p.allocated) / 1024 ** 3).toFixed(0)} GB left. ZFS slows down noticeably past about 90%, ` +
            `and a pool with no free space cannot even delete files cleanly.`,
        });
      } else if (pct < cfg.capacityPercent - 2) {
        // Two points of hysteresis, so a pool hovering on the line does not
        // notify every time a log file rotates.
        await clear(key);
      }
    }

    /* --- read/write/checksum errors on any member --- */
    if (cfg.zfsErrors) {
      for (const [role, vdevs] of Object.entries(p.topology ?? {})) {
        for (const vdev of vdevs ?? []) {
          const walk = async (node: VdevNode): Promise<void> => {
            const s = node.stats ?? {};
            const total = (s.read_errors ?? 0) + (s.write_errors ?? 0) + (s.checksum_errors ?? 0);
            const name = node.disk ?? node.device;
            const key = `zfs:errors:${p.name}:${name}`;
            if (name && total === 0) {
              // Back to zero means somebody cleared the counters or replaced
              // the drive. Forgetting the notice then is what lets the next
              // error on this member be reported; it used to stay for good,
              // so a drive only ever got one warning in its life.
              await clear(key);
            } else if (name) {
              await raise(conn, {
                level: "bad",
                category: "zfs",
                key,
                title: `${name} is returning errors in ${p.name}`,
                detail:
                  `${s.read_errors ?? 0} read, ${s.write_errors ?? 0} write, ${s.checksum_errors ?? 0} checksum ` +
                  `on the ${role} vdev. Checksum errors mean the drive handed back data that was wrong rather than failing outright.`,
              });
            }
            for (const c of node.children ?? []) await walk(c);
          };
          await walk(vdev);
        }
      }
    }

    /* --- a scrub that has just finished --- */
    if (cfg.scrubs && p.scan?.function === "SCRUB" && p.scan.state === "FINISHED") {
      const ended = p.scan.end_time?.$date ?? 0;
      const seen = lastScrubEnd.get(conn.id) ?? new Map<string, number>();
      lastScrubEnd.set(conn.id, seen);
      if (ended && seen.get(p.name) !== ended) {
        const first = !seen.has(p.name);
        seen.set(p.name, ended);
        // The first poll only records where things stand; announcing the last
        // scrub on every restart would be a lie about when it happened.
        if (!first) {
          const errors = p.scan.errors ?? 0;
          await raise(conn, {
            level: errors > 0 ? "bad" : "info",
            category: "scrub",
            key: `scrub:${p.name}:${ended}`,
            title:
              errors > 0
                ? `Scrub of ${p.name} found ${errors} error${errors === 1 ? "" : "s"}`
                : `Scrub of ${p.name} finished cleanly`,
            detail:
              errors > 0
                ? "ZFS checked every byte and could not repair everything it found. Look at the drives in this pool."
                : "ZFS read every byte in the pool and found nothing wrong.",
          });
        }
      }
    }
  }
}

async function checkTemperatures(conn: store.Connection, nas: TrueNas): Promise<void> {
  const cfg = settings.get().notify.watch;
  if (!cfg.temperature) return;
  const temps = await nas.call<Record<string, number | null>>("disk.temperatures", [], 10_000);
  snapshotFor(conn.id).hot = Object.entries(temps)
    .filter(([, t]) => t !== null && t !== 0 && t >= cfg.temperatureC)
    .map(([disk, t]) => `${disk} ${t}°C`);
  for (const [disk, t] of Object.entries(temps)) {
    // 0 is what a drive that cannot report says, not a very cold drive.
    if (t === null || t === 0) continue;
    const key = `temp:${disk}`;
    if (t >= cfg.temperatureC) {
      await raise(conn, {
        level: t >= cfg.temperatureC + 8 ? "bad" : "warn",
        category: "temperature",
        key,
        title: `${disk} is running at ${t}°C`,
        detail: `Above the ${cfg.temperatureC}°C mark set for this server. Check that the fans are turning and that nothing is blocking airflow.`,
      });
    } else if (t < cfg.temperatureC - 3) {
      await clear(key);
    }
  }
}

async function checkApps(conn: store.Connection, nas: TrueNas): Promise<void> {
  const cfg = settings.get().notify.watch;
  if (!cfg.apps && !cfg.updates) return;
  const apps = await nas.call<AppRow[]>("app.query", [], 10_000);

  const before = lastAppState.get(conn.id);
  const now = new Map(apps.map((a) => [a.name, a.state]));
  lastAppState.set(conn.id, now);

  if (cfg.apps && before) {
    const at = Date.now();
    for (const [name, state] of now) {
      const was = before.get(name);
      const key = `app:down:${name}`;
      const excuse = `${conn.id}\n${name}`;
      if (state === "RUNNING") {
        excusedDown.delete(excuse);
        await clear(key);
        continue;
      }
      if (was === "RUNNING") {
        // Stopped, restarted or updated from this console a moment ago: the
        // person who did it does not need telling.
        const expected = appChangeExpected(conn.id, name, at);
        if (expected) {
          // …unless it was meant to come back and does not. The change from
          // running to stopped happens once, so it has to be remembered here
          // or the app is never looked at again.
          if (!expected.stays) excusedDown.set(excuse, at + EXPECTED_FOR);
          continue;
        }
        await raise(conn, {
          level: "bad",
          category: "app",
          key,
          title: `${name} stopped`,
          detail: `The app was running and is now ${String(state).toLowerCase()}. TrueNAS does not raise an alert for this.`,
        });
        continue;
      }
      const until = excusedDown.get(excuse);
      if (until !== undefined && at > until) {
        excusedDown.delete(excuse);
        await raise(conn, {
          level: "warn",
          category: "app",
          key,
          title: `${name} has not come back`,
          detail:
            `It was restarted or updated from this console and is still ${String(state).toLowerCase()} ten minutes ` +
            `later. Open its logs to see why.`,
        });
      }
    }
    for (const excuse of [...excusedDown.keys()]) {
      const [id, app] = excuse.split("\n");
      if (id === conn.id && !now.has(app)) excusedDown.delete(excuse);
    }
  }

  if (cfg.updates) {
    const updatable = apps.filter((a) => a.upgrade_available).sort((a, b) => a.name.localeCompare(b.name));
    /*
     * Keyed by the versions on offer as well as the names. By names alone,
     * "plex can be updated" was said once and then never again — the next
     * update for plex had the same key as the last one. And a set that has
     * changed is forgotten, so the old notice does not sit there for good.
     */
    const prefix = `apps:updates:${conn.id}:`;
    const key = prefix + updatable.map((a) => `${a.name}@${a.latest_version ?? a.version ?? ""}`).join(",");
    for (const old of settings.keysWithPrefix(prefix)) if (old !== key || !updatable.length) await clear(old);
    if (updatable.length) {
      await raise(conn, {
        level: "info",
        category: "update",
        key,
        title: `${updatable.length} app${updatable.length === 1 ? "" : "s"} can be updated`,
        detail: updatable.map((a) => a.name).join(", "),
      });
    }
  }

  const snap = snapshotFor(conn.id);
  snap.appsDown = apps.filter((a) => a.state !== "RUNNING" && a.state !== "STOPPED").map((a) => a.name);
  snap.appsStopped = apps.filter((a) => a.state === "STOPPED").length;
  snap.appsTotal = apps.length;
  snap.appUpdates = apps.filter((a) => a.upgrade_available).map((a) => a.name);
}

/* ----------------------------------------------------------------- loop */

/* ------------------------------------------------- the console's own updates */

/**
 * Six hours between checks of this repository's releases.
 *
 * GitHub allows an unauthenticated address 60 requests an hour. The watch loop
 * runs every minute, so checking on every pass would spend the entire budget
 * on this one thing and start failing at the top of each hour — and a release
 * that lands is not something anybody needs to hear about within the minute.
 */
const RELEASE_INTERVAL = 6 * 60 * 60 * 1000;
let nextReleaseCheck = 0;

/**
 * Somewhere to deliver a notice that is not about any particular NAS.
 *
 * Mail goes through a NAS's own SMTP configuration, so one has to be picked.
 * A connected server is preferred over the default, because mail through a
 * server that is not answering does not arrive.
 */
function deliveryConn(): store.Connection | null {
  const all = store.all();
  return all.find((c) => isConnected(c)) ?? all.find((c) => c.isDefault) ?? all[0] ?? null;
}

/**
 * Is there a newer EzNAS than the one running.
 *
 * Deliberately separate from the `updates` watch above, which is about TrueNAS
 * having an update. Folding the two together would mean one switch quietly
 * governing two unrelated things, and somebody turning off NAS update noise
 * would stop hearing about security fixes to this console.
 */
async function checkConsoleRelease(): Promise<void> {
  if (!settings.get().notify.watch.consoleUpdates) return;
  if (Date.now() < nextReleaseCheck) return;
  // Stamped before the request, not after: a GitHub outage must not turn into
  // a retry every minute.
  nextReleaseCheck = Date.now() + RELEASE_INTERVAL;

  const conn = deliveryConn();
  if (!conn) return;

  const result = await selfUpdate.check(VERSION);
  if (!result.updateAvailable || !result.latest) return;

  const release = result.latest;
  const notes = release.notes.trim().split(/\r?\n/).slice(0, 6).join("\n");

  await raise(conn, {
    level: "info",
    category: "console-update",
    // Keyed by version, so each release is announced once and the next one is
    // still announced.
    key: `console:update:${release.version}`,
    server: "EzNAS",
    title: `EzNAS ${release.version} is available`,
    detail:
      `You are running ${VERSION}.` + (notes ? `\n\n${notes}` : "") + `\n\nInstall it under Settings → App updates.`,
  });
}

/* ---------------------------------------------------------- weekly summary */

/** What the checks last saw on one server — the raw material of the summary. */
interface Snapshot {
  at: number;
  reachable: boolean;
  pools: Array<{ name: string; status: string; healthy: boolean; percent: number; freeBytes: number; errors: number }>;
  disks: number;
  hot: string[];
  appsTotal: number;
  appsDown: string[];
  appsStopped: number;
  appUpdates: string[];
}
const snapshots = new Map<string, Snapshot>();

function snapshotFor(connId: string): Snapshot {
  let snap = snapshots.get(connId);
  if (!snap) {
    snap = {
      at: 0,
      reachable: false,
      pools: [],
      disks: 0,
      hot: [],
      appsTotal: 0,
      appsDown: [],
      appsStopped: 0,
      appUpdates: [],
    };
    snapshots.set(connId, snap);
  }
  return snap;
}

const WEEK = 7 * 24 * 60 * 60 * 1000;
const size = (bytes: number): string =>
  bytes >= 1024 ** 4 ? `${(bytes / 1024 ** 4).toFixed(1)} TiB` : `${(bytes / 1024 ** 3).toFixed(0)} GiB`;

/**
 * The week in a few lines: what a person would look for on the dashboard,
 * for the people who do not open the dashboard.
 */
export function digestText(now = Date.now()): { title: string; detail: string; problems: number } {
  const lines: string[] = [];
  let problems = 0;
  for (const conn of store.all()) {
    const snap = snapshots.get(conn.id);
    if (!snap || !snap.reachable) {
      problems++;
      lines.push(`${conn.name}: not answering.`);
      continue;
    }
    const parts: string[] = [];
    for (const p of snap.pools) {
      const bad = !p.healthy || p.status !== "ONLINE" || p.errors > 0;
      if (bad) problems++;
      parts.push(
        `pool ${p.name} ${bad ? `${p.status.toLowerCase()}${p.errors ? `, ${p.errors} errors` : ""}` : "healthy"}, ` +
          `${p.percent.toFixed(0)}% full (${size(p.freeBytes)} free)`,
      );
    }
    if (!snap.pools.length) parts.push("no pools");
    parts.push(
      `${snap.disks} drive${snap.disks === 1 ? "" : "s"}${snap.hot.length ? `, running hot: ${snap.hot.join(", ")}` : ""}`,
    );
    if (snap.hot.length) problems++;
    if (snap.appsTotal) {
      const running = snap.appsTotal - snap.appsDown.length - snap.appsStopped;
      parts.push(
        `${running} of ${snap.appsTotal} apps running` +
          (snap.appsDown.length ? ` (down: ${snap.appsDown.join(", ")})` : ""),
      );
      if (snap.appsDown.length) problems++;
      if (snap.appUpdates.length) parts.push(`updates waiting for ${snap.appUpdates.join(", ")}`);
    }
    lines.push(`${conn.name}: ${parts.join("; ")}.`);
  }
  const standing = settings.allEvents().filter((e) => e.level !== "info" && now - e.at < WEEK).length;
  if (standing) lines.push(`${standing} warning${standing === 1 ? "" : "s"} raised in the last seven days.`);
  return {
    title: problems
      ? `Weekly summary: ${problems} thing${problems === 1 ? "" : "s"} to look at`
      : "Weekly summary: all well",
    detail: lines.join("\n") || "No servers are configured.",
    problems,
  };
}

/** Send the summary now, whatever the calendar says. */
export async function sendDigest(now = Date.now()): Promise<{ title: string; detail: string }> {
  const conn = deliveryConn();
  if (!conn) throw new Error("There is no server to summarise yet.");
  const text = digestText(now);
  await raise(
    conn,
    { level: text.problems ? "warn" : "info", category: "digest", key: `digest:${now}`, server: "EzNAS", ...text },
    true,
  );
  settings.markDigestSent(now);
  return text;
}

async function checkDigest(now = Date.now()): Promise<void> {
  if (settings.get().notify.digest !== "weekly") return;
  if (now - settings.get().digestSentAt < WEEK) return;
  // Not before something has been looked at: a summary written at startup
  // would say every server is not answering.
  if (![...snapshots.values()].some((s) => s.at)) return;
  await sendDigest(now);
}

async function pollOnce(): Promise<void> {
  // One at a time. The timer and the "check now" button used to be able to
  // run two at once, and the second found the first's notice still on its way
  // out and sent it again.
  if (polling) return polling;
  polling = pollInner().finally(() => {
    polling = null;
  });
  return polling;
}
let polling: Promise<void> | null = null;

async function pollInner(): Promise<void> {
  // Locked: the stored credentials cannot be opened until an administrator
  // enters the passphrase, so there is nothing to check and nothing to report
  // as unreachable.
  if (store.locked()) return;
  const cfg = settings.get().notify.watch;

  // Before the checks: one of them may be about to clear a condition, and a
  // notice that was never delivered should go out, late, rather than vanish.
  try {
    await retryPending();
  } catch (e) {
    console.error("[watch] retrying deliveries:", e instanceof Error ? e.message : e);
  }

  // Not inside the loop below: a release of this console is not a property of
  // any one NAS, and checking once per configured server would announce it
  // twice to somebody with two.
  try {
    await checkConsoleRelease();
  } catch (e) {
    // GitHub being unreachable is not a problem with the NAS, and must not
    // stop the checks that are.
    console.error("[watch] release check:", e instanceof Error ? e.message : e);
  }

  // An API key about to run out: the console would simply stop reaching that
  // NAS one morning, with nothing on the NAS side to say why.
  try {
    const expiring = store.keyExpiryNotices();
    const byConn = new Map(expiring.map((n) => [n.connId, n]));
    for (const conn of store.all()) {
      const n = byConn.get(conn.id);
      if (n)
        await raise(conn, {
          level: n.level === "critical" ? "bad" : "warn",
          category: "console",
          key: n.key,
          title: n.title,
          detail: n.detail,
        });
      else await clear(`nas:keyexpiry:${conn.id}`);
    }
  } catch (e) {
    console.error("[watch] key expiry:", e instanceof Error ? e.message : e);
  }

  for (const conn of store.all()) {
    const key = `nas:unreachable:${conn.id}`;
    const snap = snapshotFor(conn.id);

    /*
     * A stored key that cannot be read — the secret changed under it — used
     * to throw from here and end the whole pass, for every server, every
     * minute. It is one server's problem and is reported as one.
     */
    let nas: TrueNas;
    try {
      nas = store.clientFor(conn);
    } catch (e) {
      snap.reachable = false;
      try {
        await raise(conn, {
          level: "bad",
          category: "reachability",
          key: `nas:key:${conn.id}`,
          title: `${conn.name}: the saved API key cannot be read`,
          detail:
            "It was encrypted with a different secret than this console is running with. Enter the API key again " +
            "under Settings, or restore the SESSION_SECRET the console used to have.",
        });
      } catch (err) {
        console.error(
          `[watch] ${conn.name}:`,
          err instanceof Error ? err.message : err,
          e instanceof Error ? e.message : e,
        );
      }
      continue;
    }
    await clear(`nas:key:${conn.id}`);

    if (!nas.connected) {
      snap.reachable = false;
      if (!downSince.has(conn.id)) downSince.set(conn.id, Date.now());
      // Restarted or shut down from this console a moment ago: the person
      // who did it does not need telling.
      if (cfg.reachability && !outageExpected(conn.id)) {
        await raise(conn, {
          level: "bad",
          category: "reachability",
          key,
          title: `${conn.name} is not answering`,
          detail:
            nas.lastError ??
            "The console cannot reach this server. Nothing else about it can be checked until it comes back.",
        });
      }
      // Everything below needs a live connection, and a NAS that is down has
      // not "lost every disk" — skipping keeps a reboot from generating a
      // removal event for the whole chassis.
      continue;
    }
    // Back. Worth saying only if its going was said — an outage that was
    // expected, or never noticed by anybody, has no all-clear to give.
    const announced = settings.hasActive(key);
    const notice = announced
      ? [...settings.allEvents(), ...settings.pendingEvents()].find((e) => e.key === key)
      : undefined;
    const since = Math.min(downSince.get(conn.id) ?? Infinity, notice?.at ?? Infinity);
    // The restart that was asked for has happened, or its time is up: the
    // next time this NAS stops answering is news again.
    const expected = expectedOutage.get(conn.id);
    if (expected && (downSince.has(conn.id) || Date.now() > expected.until)) expectedOutage.delete(conn.id);
    downSince.delete(conn.id);
    await clear(key);
    if (announced && Number.isFinite(since)) await answeringAgain(conn, since, notice?.pending);
    snap.reachable = true;
    snap.at = Date.now();

    // One failing check must not stop the others: a NAS that refuses
    // disk.temperatures should still have its pools watched.
    for (const check of [checkDisks, checkPools, checkTemperatures, checkApps]) {
      try {
        await check(conn, nas);
      } catch (e) {
        console.error(`[watch] ${conn.name} ${check.name}:`, e instanceof Error ? e.message : e);
      }
    }
  }

  // A server that has been removed has nothing more to be summarised.
  for (const id of [...snapshots.keys()]) if (!store.all().some((c) => c.id === id)) snapshots.delete(id);
  for (const id of [...downSince.keys()]) if (!store.all().some((c) => c.id === id)) downSince.delete(id);

  try {
    await checkDigest();
  } catch (e) {
    console.error("[watch] weekly summary:", e instanceof Error ? e.message : e);
  }
}

let timer: NodeJS.Timeout | null = null;

export function start(intervalMs = 60_000): void {
  if (timer) return;
  // A short delay so the first poll happens after connections are up, which
  // avoids a baseline built from an empty list.
  setTimeout(() => void pollOnce().catch((e) => console.error("[watch]", e)), 8000);
  timer = setInterval(() => void pollOnce().catch((e) => console.error("[watch]", e)), intervalMs);
}

export function stop(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Run every check immediately, for the "check now" button. */
export const runNow = pollOnce;
