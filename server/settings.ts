import { createHash, randomUUID } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { encrypt, decrypt } from "./store.js";
import { dataFile, keepAside, writeState } from "./paths.js";
import type { SmtpConfig, SmtpSecurity } from "./smtp.js";
import type { Webhook } from "./webhooks.js";

/**
 * Console settings — everything that belongs to this dashboard rather than to
 * a NAS. Theme, second factor, and who gets told when a disk vanishes.
 */

export interface Settings {
  theme: string;
  mfa: { enabled: boolean; secretEnc: string | null; recoveryHashes: string[] };
  notify: {
    /** Watch the disk list and raise an event when it changes. */
    watchDisks: boolean;
    /** Also send mail through the NAS's own SMTP configuration. */
    email: boolean;
    recipients: string[];
    /**
     * What the console watches for itself.
     *
     * TrueNAS raises alerts for some of this and stays quiet about the rest —
     * it says nothing when an app falls over, nothing when a pool crosses a
     * capacity line you care about rather than the one it cares about, and
     * nothing at all about a disk that was never in a pool. These are the
     * console's own checks, with thresholds that belong to this household.
     */
    watch: {
      poolHealth: boolean;
      capacity: boolean;
      capacityPercent: number;
      temperature: boolean;
      temperatureC: number;
      zfsErrors: boolean;
      apps: boolean;
      scrubs: boolean;
      /** TrueNAS having an update available. */
      updates: boolean;
      /** A newer EzNAS release being published. Not the same thing. */
      consoleUpdates: boolean;
      reachability: boolean;
    };
    /** Only email about things at least this serious. */
    emailLevel: "info" | "warn" | "bad";
    /** Push targets — Discord, Telegram, ntfy, or anything that takes a POST. */
    webhooks: Webhook[];
    /** Put a name in the message, so a push reads like a person wrote it. */
    greetName: string;
    /** A summary of how the servers are, once a week, whether or not anything is wrong. */
    digest: "off" | "weekly";
  };
  /**
   * A mail server of the console's own.
   *
   * Mail otherwise goes out through a NAS's mail settings, which cannot carry
   * the one message that matters most: that the NAS has stopped answering.
   */
  smtp: {
    enabled: boolean;
    host: string;
    port: number;
    security: SmtpSecurity;
    user: string;
    /** Encrypted like an API key. Never sent to the browser. */
    passwordEnc: string | null;
    from: string;
    /** Who to write to. Empty means the notification recipients above. */
    to: string[];
  };
  /** When the last weekly summary went out. */
  digestSentAt: number;
  /**
   * What the household calls this server and its pools.
   *
   * "tank14" is a ZFS name and has to stay one — every command, every alert
   * and the NAS's own interface use it. This is a label drawn on top, kept
   * here rather than on the NAS so that renaming a pool in this console cannot
   * possibly rename anything real.
   */
  names: {
    server: string;
    pools: Record<string, { label?: string; icon?: string }>;
  };
}

const FILE = dataFile("SETTINGS_FILE", "settings.json");

const DEFAULTS: Settings = {
  // Empty means no server-side preference: the browser picks between
  // daylight and midnight from prefers-color-scheme at first paint, and the
  // session endpoint stops overriding that pick with a stale default. Once a
  // user chooses a theme in Settings it is persisted here as its name.
  theme: "",
  mfa: { enabled: false, secretEnc: null, recoveryHashes: [] },
  notify: {
    watchDisks: true,
    email: false,
    recipients: [],
    watch: {
      poolHealth: true,
      capacity: true,
      capacityPercent: 85,
      temperature: true,
      temperatureC: 50,
      zfsErrors: true,
      apps: true,
      scrubs: true,
      updates: true,
      consoleUpdates: true,
      reachability: true,
    },
    emailLevel: "warn",
    webhooks: [],
    greetName: "",
    digest: "off",
  },
  smtp: { enabled: false, host: "", port: 587, security: "starttls", user: "", passwordEnc: null, from: "", to: [] },
  digestSentAt: 0,
  names: { server: "", pools: {} },
};

let current: Settings = structuredClone(DEFAULTS);

export function load(): void {
  if (!existsSync(FILE)) {
    save();
    return;
  }
  try {
    // Merged over the defaults so a settings file written by an older build
    // gains new keys instead of leaving them undefined.
    const disk = JSON.parse(readFileSync(FILE, "utf8")) as Partial<Settings>;
    if (!disk || typeof disk !== "object" || Array.isArray(disk)) throw new Error("not a settings object");
    current = {
      ...DEFAULTS,
      ...disk,
      mfa: { ...DEFAULTS.mfa, ...(disk.mfa ?? {}) },
      notify: {
        ...DEFAULTS.notify,
        ...(disk.notify ?? {}),
        watch: { ...DEFAULTS.notify.watch, ...((disk.notify as Partial<Settings["notify"]>)?.watch ?? {}) },
        webhooks: openWebhooks((disk.notify as Partial<Settings["notify"]>)?.webhooks ?? []),
      },
      smtp: { ...DEFAULTS.smtp, ...(disk.smtp ?? {}) },
      names: { ...DEFAULTS.names, ...(disk.names ?? {}) },
    };
    // Written back at once when anything was found in the clear, so a file
    // from an older build stops holding its webhook addresses as plain text.
    if (foundInClear) save();
  } catch (e) {
    // Kept aside: the next save would otherwise replace every webhook, every
    // nickname and the mail settings with the defaults.
    const aside = keepAside(FILE);
    console.error(`[settings] unreadable, using defaults.${aside ? ` The old file was kept as ${aside}.` : ""}`, e);
    current = structuredClone(DEFAULTS);
  }
}

/*
 * Push targets are credentials: a Discord or generic webhook address lets
 * anybody who holds it post, a Telegram bot token is the bot, and an ntfy
 * topic is the address by another name. They sat in settings.json as plain
 * text while the API keys beside them were encrypted.
 *
 * In memory they stay as they were, so nothing that sends has to know. On
 * disk each is `enc:<blob>`, sealed with the same key as the API keys. A
 * value with no prefix is one an older build wrote; it is read as it is and
 * sealed by the save that follows.
 */
const SEALED = "enc:";
const SECRET_FIELDS = ["url", "botToken", "topic"] as const;
/** Values that could not be opened — the key changed, or the console is locked — kept so a save does not destroy them. */
const unopened = new Map<string, string>();
let foundInClear = false;

function openWebhooks(disk: Webhook[]): Webhook[] {
  foundInClear = false;
  unopened.clear();
  return (Array.isArray(disk) ? disk : []).map((stored) => {
    const hook = { ...stored };
    for (const field of SECRET_FIELDS) {
      const value = hook[field];
      if (typeof value !== "string" || value === "") continue;
      if (!value.startsWith(SEALED)) {
        foundInClear = true;
        continue;
      }
      try {
        hook[field] = decrypt(value.slice(SEALED.length));
      } catch {
        unopened.set(`${hook.id}\n${field}`, value);
        hook[field] = "";
        console.error(`[settings] a notification target's ${field} could not be decrypted; it is kept but unused.`);
      }
    }
    return hook;
  });
}

function sealWebhooks(hooks: Webhook[]): Webhook[] {
  return hooks.map((open) => {
    const hook = { ...open };
    for (const field of SECRET_FIELDS) {
      const value = hook[field];
      if (typeof value === "string" && value !== "") hook[field] = SEALED + encrypt(value);
      else {
        const kept = unopened.get(`${hook.id}\n${field}`);
        if (kept) hook[field] = kept;
      }
    }
    return hook;
  });
}

function save(): void {
  const onDisk = { ...current, notify: { ...current.notify, webhooks: sealWebhooks(current.notify.webhooks) } };
  writeState(FILE, JSON.stringify(onDisk, null, 2));
}

export const get = (): Settings => current;

export function patch(next: Partial<Settings>): Settings {
  current = {
    ...current,
    ...next,
    mfa: { ...current.mfa, ...(next.mfa ?? {}) },
    notify: {
      ...current.notify,
      ...(next.notify ?? {}),
      watch: { ...current.notify.watch, ...(next.notify?.watch ?? {}) },
    },
    smtp: { ...current.smtp, ...(next.smtp ?? {}) },
    names: { ...current.names, ...(next.names ?? {}) },
  };
  save();
  return current;
}

/* -------------------------------------------------------------------- mail */

/** The console's own mail server, ready to use — or null when it has none switched on. */
export function smtpConfig(): SmtpConfig | null {
  const m = current.smtp;
  if (!m.enabled || !m.host || !m.from) return null;
  let password: string | undefined;
  if (m.passwordEnc) {
    try {
      password = decrypt(m.passwordEnc);
    } catch {
      // Encrypted under a key this console no longer has. Trying without it
      // gets the server's own "authentication required", which says what to do.
      password = undefined;
    }
  }
  return { host: m.host, port: m.port, security: m.security, user: m.user || undefined, password, from: m.from };
}

/** Who notification mail goes to. */
export const mailRecipients = (): string[] => (current.smtp.to.length ? current.smtp.to : current.notify.recipients);

/** Save mail settings. `password`: a string sets it, null clears it, undefined leaves it. */
export function setSmtp(next: Omit<Settings["smtp"], "passwordEnc">, password: string | null | undefined): void {
  const passwordEnc = password === null ? null : password ? encrypt(password) : current.smtp.passwordEnc;
  current = { ...current, smtp: { ...next, passwordEnc } };
  save();
}

/** What the browser may see of the mail settings: everything but the password. */
export function smtpView() {
  const { passwordEnc, ...rest } = current.smtp;
  return { ...rest, hasPassword: !!passwordEnc };
}

export function markDigestSent(at = Date.now()): void {
  current = { ...current, digestSentAt: at };
  save();
}

/** What the browser may see — never the TOTP secret or the recovery hashes. */
export function publicView(forAdmin = true) {
  return {
    theme: current.theme,
    mfa: { enabled: current.mfa.enabled, recoveryRemaining: current.mfa.recoveryHashes.length },
    notify: {
      ...current.notify,
      // A Telegram bot token is a credential: anybody holding it can post as
      // that bot. The browser gets to see that a hook exists, not its secret.
      //
      // Administrators only, all of it. A Discord or generic webhook's address
      // is its credential — whoever has the URL can post to the channel — and
      // an ntfy topic is the same thing by another name. A viewer cannot edit
      // these, so has no use for them.
      webhooks: forAdmin
        ? current.notify.webhooks.map((w) => ({
            ...w,
            botToken: w.botToken ? "********" : undefined,
          }))
        : [],
      recipients: forAdmin ? current.notify.recipients : [],
    },
    // Whether the console can send mail by itself. The details are an
    // administrator's, at /api/console/smtp.
    smtp: { enabled: current.smtp.enabled, configured: !!(current.smtp.host && current.smtp.from) },
    names: current.names,
  };
}

/* ---------------------------------------------------------------- 2FA bits */

export const mfaSecret = (): string | null => (current.mfa.secretEnc ? decrypt(current.mfa.secretEnc) : null);

export function setMfa(secret: string | null, recovery: string[]): void {
  patch({
    mfa: {
      enabled: !!secret,
      secretEnc: secret ? encrypt(secret) : null,
      recoveryHashes: recovery.map(hashRecovery),
    },
  });
}

const hashRecovery = (code: string): string =>
  createHash("sha256")
    .update(code.replace(/[^A-Z0-9]/gi, "").toUpperCase())
    .digest("hex");

/**
 * Spend a recovery code.
 *
 * Removing it on use is the whole point: a recovery code that still works
 * after it has been used is just a second password with none of the care.
 */
export function consumeRecovery(code: string): boolean {
  const h = hashRecovery(code);
  const idx = current.mfa.recoveryHashes.indexOf(h);
  if (idx === -1) return false;
  const left = [...current.mfa.recoveryHashes];
  left.splice(idx, 1);
  patch({ mfa: { ...current.mfa, recoveryHashes: left } });
  return true;
}

/* ------------------------------------------------------------------ events */

/**
 * One thing worth telling somebody about.
 *
 * Generalised from a disk-only record: the console now watches pools, space,
 * temperature, apps, scrubs and its own connection, and every one of those has
 * to arrive in the same place as "a disk was pulled" rather than in a second
 * inbox.
 *
 * `key` is what stops a standing condition becoming a notification per poll. A
 * pool that is 91% full is one notice, not one every thirty seconds until
 * somebody deletes something.
 */
export type NoticeLevel = "info" | "warn" | "bad";

export interface Notice {
  id: string;
  at: number;
  level: NoticeLevel;
  category: string;
  key: string;
  title: string;
  detail: string;
  server: string;
  seen: boolean;
  emailed: boolean;
  /**
   * Cleared from the list by the person, but the condition has not gone away.
   *
   * "Clear all" used to delete the records outright. The records are also how
   * the watcher knows a standing condition has already been reported, so the
   * next check found nothing, took every one for new and sent them all again
   * — clearing the list was the surest way to be notified about everything in
   * it. A hidden notice is not shown and still counts as reported.
   */
  hidden?: boolean;
  /** Deliveries that have not succeeded yet. See monitors.ts. */
  pending?: PendingDelivery;
  /**
   * The condition went away while a delivery was still owed.
   *
   * The notice used to be deleted at that moment, and what it was owed with
   * it — so a NAS that was down for an hour and came back was never mailed
   * about at all. It is kept until it has been delivered, under a key of its
   * own so the next occurrence is still reported.
   */
  resolvedAt?: number;
}

export interface PendingDelivery {
  /** The connection the notice was raised for; mail is sent through a NAS. */
  conn: string;
  /** Ids of the webhooks still owed this notice. */
  hooks: string[];
  email: boolean;
  tries: number;
  /** Not before this. */
  nextAt: number;
}

/** The old disk-shaped record, still on disk in installs that predate notices. */
interface LegacyDiskEvent {
  id: string;
  at: number;
  kind: "removed" | "added";
  disk: string;
  model: string;
  size: number;
  serial: string;
  pool: string | null;
  seen: boolean;
  emailed: boolean;
}

const EVENTS_FILE = dataFile("EVENTS_FILE", "events.json");
let events: Notice[] = [];

export function loadEvents(): void {
  if (!existsSync(EVENTS_FILE)) return;
  try {
    const raw = JSON.parse(readFileSync(EVENTS_FILE, "utf8")) as Array<Notice | LegacyDiskEvent>;
    // Anything written by an older build is disk-shaped. Converting rather
    // than discarding keeps the notification history across the upgrade.
    events = raw.map((e) =>
      "kind" in e
        ? {
            id: e.id,
            at: e.at,
            seen: e.seen,
            emailed: e.emailed,
            level: e.kind === "removed" ? "bad" : "info",
            category: "disk",
            key: `disk:${e.kind}:${e.serial || e.disk}`,
            title: e.kind === "removed" ? `Disk removed: ${e.disk}` : `New disk: ${e.disk}`,
            detail: `${e.model || "unknown model"} · ${(e.size / 1024 ** 3).toFixed(0)} GB${e.pool ? ` · was in ${e.pool}` : ""}`,
            server: "",
          }
        : e,
    );
  } catch {
    events = [];
  }
}

function saveEvents(): void {
  // Kept bounded: this is a notification feed, not an audit log, and an
  // unbounded file would grow forever on a flapping backplane.
  writeState(EVENTS_FILE, JSON.stringify(events.slice(0, 200), null, 2));
}

export function addEvent(e: Omit<Notice, "id" | "at" | "seen" | "emailed">): Notice {
  const full: Notice = { ...e, id: randomUUID(), at: Date.now(), seen: false, emailed: false };
  events.unshift(full);
  events = events.slice(0, 200);
  saveEvents();
  return full;
}

/** What the person sees: everything they have not cleared. */
export const allEvents = (): Notice[] => events.filter((e) => !e.hidden);

/**
 * Whether this exact condition has already been reported and not gone away —
 * cleared from view or not.
 */
export const hasActive = (key: string): boolean => events.some((e) => e.key === key);

/** Notices still owed a delivery. */
export const pendingEvents = (): Notice[] => events.filter((e) => e.pending);

/** Record what is still owed for a notice, or that nothing is. */
export function setPending(id: string, pending: PendingDelivery | null): void {
  events = events.map((e) => {
    if (e.id !== id) return e;
    const { pending: _was, ...rest } = e;
    return pending ? { ...rest, pending } : rest;
  });
  saveEvents();
}

/** Forget a condition so that, if it happens again, it is reported again. */
export function clearKey(key: string): void {
  const before = events.length;
  events = events.filter((e) => e.key !== key);
  if (events.length !== before) saveEvents();
}

/**
 * A condition has gone away. Forget it — except what is still owed a
 * delivery, which is kept, marked as over, and handed back to be sent.
 */
export function resolveKey(key: string, now = Date.now()): Notice[] {
  if (!events.some((e) => e.key === key)) return [];
  const owed: Notice[] = [];
  events = events.flatMap((e) => {
    if (e.key !== key) return [e];
    if (!e.pending) return [];
    // A key of its own: `hasActive(key)` must be false again, or a second
    // outage would be taken for the first and never reported.
    const kept: Notice = { ...e, key: `${e.key}#over-${e.id}`, resolvedAt: now };
    owed.push(kept);
    return [kept];
  });
  saveEvents();
  return owed;
}

/** Keys currently on record that start with `prefix`. */
export const keysWithPrefix = (prefix: string): string[] => [
  ...new Set(events.filter((e) => e.key.startsWith(prefix)).map((e) => e.key)),
];

export const eventById = (id: string): Notice | undefined => events.find((e) => e.id === id);

export function markSeen(): void {
  events = events.map((e) => ({ ...e, seen: true }));
  saveEvents();
}

export function markEmailed(id: string): void {
  events = events.map((e) => (e.id === id ? { ...e, emailed: true } : e));
  saveEvents();
}

/**
 * Clear the list. Hidden, not forgotten: see `hidden` above.
 *
 * Anything still owed a delivery is no longer owed it — somebody who has just
 * cleared a notice does not want it arriving on their phone an hour later.
 */
export function clearEvents(): void {
  events = events.map((e) => {
    const { pending: _was, ...rest } = e;
    return { ...rest, seen: true, hidden: true };
  });
  saveEvents();
}
