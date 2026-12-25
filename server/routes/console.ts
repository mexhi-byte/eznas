import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dataFile, freezeState, writeStateNow } from "../paths.js";
import { AttemptLimiter, confirmed, HttpError } from "../http.js";
import * as smtp from "../smtp.js";
import { cookieHeader, issue } from "../auth.js";
import { normaliseFolders } from "../scopes.js";
import * as store from "../store.js";
import * as settings from "../settings.js";
import * as watcher from "../monitors.js";
import * as selfUpdate from "../self-update.js";
import * as webhooks from "../webhooks.js";
import * as accounts from "../accounts.js";
import * as audit from "../audit.js";
import { generateSecret, provisioningUri, recoveryCodes, verify as verifyTotp } from "../totp.js";
import type { Account } from "../accounts.js";
import { VERSION } from "../version.js";
import { bodyOf, json, optStr, str } from "../http.js";
import { probeCertificate } from "../tls-probe.js";
import { candidateHosts } from "../discover.js";
import type { ConsoleRouteContext } from "./context.js";

/**
 * The console's own routes: its accounts, its settings, its second factor,
 * its updates, its notifications, and the list of servers it knows. None of
 * these need a NAS, which is why they run before one is chosen — a console
 * with no server configured still has to let you add one.
 */

/** An in-flight 2FA enrolment, held only until it is confirmed or expires. */
// One per account. A single slot meant two people enrolling at the same time
// each overwrote the other's secret, and the first to type a code was told it
// was wrong.
const pendingMfa = new Map<string, { secret: string; at: number; proven: boolean }>();

/** What only an administrator may ask for, even as a read. */
function adminOnly(me: { role: string }): void {
  if (me.role !== "admin") throw new HttpError("Only an administrator can do that.", 403);
}

/**
 * Guesses at a second factor from inside a session.
 *
 * Sign-in counted wrong codes; these routes did not, so a session could try
 * all million codes against "turn 2FA off" at whatever speed the network
 * allowed.
 */
const mfaAttempts = new AttemptLimiter(8, 15 * 60_000);

/**
 * Proof that whoever is at this session is the account's owner: a current
 * code, an unused recovery code, or the password. A session alone is not
 * proof — it is what an unlocked laptop hands to whoever walks past it.
 */
function proveOwner(me: Account, b: Record<string, unknown>, what: string): void {
  if (mfaAttempts.blocked(me.id)) throw new HttpError("Too many attempts. Try again in a few minutes.", 429);
  const code = String(b.code ?? "").trim();
  const password = typeof b.currentPassword === "string" ? b.currentPassword : "";
  const ok =
    (code !== "" && accounts.checkSecondFactor(me.id, code)) ||
    (password !== "" && accounts.authenticate(me.username, password)?.id === me.id);
  if (ok) {
    mfaAttempts.clear(me.id);
    return;
  }
  if (mfaAttempts.fail(me.id)) audit.note("mfa-locked", me, "second-factor changes paused after repeated wrong codes");
  throw new Error(`Enter a current code, or your password, to ${what}.`);
}

/** The account's own password, for a change that has no second factor to ask for yet. */
function provePassword(me: Account, b: Record<string, unknown>): void {
  if (mfaAttempts.blocked(me.id)) throw new HttpError("Too many attempts. Try again in a few minutes.", 429);
  const password = typeof b.currentPassword === "string" ? b.currentPassword : "";
  if (password !== "" && accounts.authenticate(me.username, password)?.id === me.id) {
    mfaAttempts.clear(me.id);
    return;
  }
  if (mfaAttempts.fail(me.id))
    audit.note("mfa-locked", me, "second-factor changes paused after repeated wrong passwords");
  throw new Error("Enter your password to set up a second factor.");
}

/** New sessions for this account everywhere; this browser keeps going with a fresh cookie. */
function reissue(me: Account, secure: boolean): Record<string, string> {
  accounts.endSessions(me.id);
  const now = accounts.byId(me.id) ?? me;
  return { "set-cookie": cookieHeader(issue(now.id, accounts.epochOf(now)), secure) };
}

let updateCheck: { at: number; value: Awaited<ReturnType<typeof selfUpdate.check>> } | null = null;

export async function handleConsoleRoutes(ctx: ConsoleRouteContext): Promise<boolean> {
  const { path, method, url, req, res, me } = ctx;
  const isAdmin = me.role === "admin";

  /* --- console accounts --- */

  if (path === "/api/accounts") {
    if (method === "GET") {
      // A viewer sees their own account, not the household's list of names.
      json(res, 200, (isAdmin ? accounts.all() : [me]).map(accounts.publicView));
      return true;
    }
    if (method === "POST") {
      const b = await bodyOf(req);
      // Said, not assumed. Anything that was not exactly "viewer" — a missing
      // field, "Viewer", a typo — used to make an administrator.
      if (b.role !== "viewer" && b.role !== "admin") {
        throw new Error('Say what this account may do: "role" is "viewer" or "admin".');
      }
      json(
        res,
        200,
        accounts.publicView(
          accounts.create({
            username: str(b, "username"),
            password: str(b, "password"),
            role: b.role,
            folders: normaliseFolders(b.folders),
          }),
        ),
      );
      return true;
    }
  }

  const accountMatch = /^\/api\/accounts\/([^/]+)$/.exec(path);
  if (accountMatch) {
    const id = accountMatch[1];
    if (method === "PUT") {
      const b = await bodyOf(req);
      const password = optStr(b, "password");
      // Changing your own password means proving you know the current one. A
      // signed-in session is not proof: it is what an unlocked laptop hands to
      // whoever walks past it.
      if (id === me.id && password) {
        if (!accounts.authenticate(me.username, String(b.currentPassword ?? ""))) {
          throw new Error("Enter your current password to change it.");
        }
      }
      /*
       * An account that is not an administrator reaches this for one reason:
       * its own password. Everything else in the body is dropped rather than
       * trusted — a viewer who could send "role": "admin" here would be one.
       */
      if (!isAdmin && !password) throw new HttpError("Only an administrator can change that.", 403);
      const updated = accounts.update(
        id,
        isAdmin
          ? {
              username: optStr(b, "username"),
              password,
              role: b.role === "viewer" ? "viewer" : b.role === "admin" ? "admin" : undefined,
              folders: b.folders === undefined ? undefined : normaliseFolders(b.folders),
            }
          : { password },
      );
      // Changing a password ends every session the account had, this one
      // included. Whoever just proved they know both passwords gets a new one
      // in the same breath instead of being bounced to the sign-in page.
      const headers: Record<string, string> =
        id === me.id
          ? { "set-cookie": cookieHeader(issue(updated.id, accounts.epochOf(updated)), ctx.secure === true) }
          : {};
      json(res, 200, accounts.publicView(updated), headers);
      return true;
    }
    if (method === "DELETE") {
      if (id === me.id) throw new Error("You cannot delete the account you are signed in with.");
      // The name typed back, checked here against the account as it is
      // stored. The browser asked for it and then never sent it, so any
      // request with an id in it deleted somebody.
      const doomed = accounts.byId(id);
      if (!doomed) throw new HttpError("No such account.", 404);
      confirmed(await bodyOf(req), doomed.username);
      accounts.remove(id);
      json(res, 200, { ok: true });
      return true;
    }
  }

  /* --- console settings --- */

  if (path === "/api/settings") {
    if (method === "GET") {
      json(res, 200, settings.publicView(isAdmin));
      return true;
    }
    if (method === "PUT") {
      const b = await bodyOf(req);
      const next: Record<string, unknown> = {};
      if (optStr(b, "theme")) next.theme = optStr(b, "theme");
      if (b.notify && typeof b.notify === "object") {
        const n = b.notify as Record<string, unknown>;
        const current = settings.get().notify;
        const watch = (n.watch ?? {}) as Record<string, unknown>;
        const bool = (k: keyof typeof current.watch) => (watch[k] === undefined ? current.watch[k] : watch[k] === true);
        const num = (k: "capacityPercent" | "temperatureC", lo: number, hi: number) =>
          watch[k] === undefined ? current.watch[k] : Math.min(hi, Math.max(lo, Number(watch[k]) || current.watch[k]));
        next.notify = {
          watchDisks: n.watchDisks !== false,
          email: n.email === true,
          recipients: Array.isArray(n.recipients) ? (n.recipients as string[]).map(String).filter(Boolean) : [],
          emailLevel: ["info", "warn", "bad"].includes(String(n.emailLevel))
            ? (n.emailLevel as "info")
            : current.emailLevel,
          watch: {
            poolHealth: bool("poolHealth"),
            capacity: bool("capacity"),
            capacityPercent: num("capacityPercent", 50, 99),
            temperature: bool("temperature"),
            temperatureC: num("temperatureC", 30, 80),
            zfsErrors: bool("zfsErrors"),
            apps: bool("apps"),
            scrubs: bool("scrubs"),
            updates: bool("updates"),
            consoleUpdates: bool("consoleUpdates"),
            reachability: bool("reachability"),
          },
          greetName: n.greetName === undefined ? current.greetName : String(n.greetName).trim().slice(0, 40),
          digest: n.digest === "weekly" ? "weekly" : n.digest === "off" ? "off" : current.digest,
          webhooks: Array.isArray(n.webhooks)
            ? (n.webhooks as Array<Record<string, unknown>>).map((w) => {
                const existing = current.webhooks.find((x) => x.id === w.id);
                const problem = webhooks.validate(w as never);
                if (problem) throw new HttpError(problem, 400);
                return {
                  id: String(w.id ?? randomUUID()),
                  kind: (["discord", "telegram", "ntfy", "generic"].includes(String(w.kind))
                    ? w.kind
                    : "generic") as never,
                  url: String(w.url ?? ""),
                  // A masked token means "unchanged" — the browser was never
                  // given the real one to send back.
                  botToken:
                    w.botToken === "********" ? existing?.botToken : w.botToken ? String(w.botToken) : undefined,
                  chatId: w.chatId ? String(w.chatId) : undefined,
                  topic: w.topic ? String(w.topic) : undefined,
                  enabled: w.enabled !== false,
                  level: (["info", "warn", "bad"].includes(String(w.level)) ? w.level : "warn") as never,
                };
              })
            : current.webhooks,
        };
      }
      if (b.names && typeof b.names === "object") {
        const n = b.names as Record<string, unknown>;
        const pools: Record<string, { label?: string; icon?: string }> = { ...settings.get().names.pools };
        for (const [pool, v] of Object.entries((n.pools as Record<string, unknown>) ?? {})) {
          const entry = (v ?? {}) as Record<string, unknown>;
          const label = String(entry.label ?? "")
            .trim()
            .slice(0, 40);
          const icon = String(entry.icon ?? "")
            .trim()
            .slice(0, 8);
          // An empty label is how a nickname is removed, so it deletes the
          // entry rather than storing a blank one that would render as a gap.
          if (!label && !icon) delete pools[pool];
          else pools[pool] = { ...(label ? { label } : {}), ...(icon ? { icon } : {}) };
        }
        next.names = {
          server: n.server === undefined ? settings.get().names.server : String(n.server).trim().slice(0, 40),
          pools,
        };
      }
      settings.patch(next as Parameters<typeof settings.patch>[0]);
      json(res, 200, settings.publicView());
      return true;
    }
  }

  /* --- second factor, on your own account --- */

  if (path === "/api/mfa/begin" && method === "POST") {
    const b = await bodyOf(req);
    /*
     * Replacing a second factor takes the one being replaced.
     *
     * This used to hand a new secret to any session, enrolled or not — so
     * "enter a current code to turn this off" could be walked around by
     * enrolling a phone of your own first, and somebody at an unlocked
     * session could move the owner's second factor to their own device.
     */
    if (me.mfa.enabled) proveOwner(me, b, "replace your second factor");
    // Setting one up for the first time takes the password. Without it,
    // somebody at an unlocked session could enrol their own phone and lock
    // the owner out of an account they never knew the password to.
    else provePassword(me, b);
    // The secret is handed out once, here, so it can be shown as a QR code. It
    // is only persisted when a valid code proves the app holds the same one.
    const secret = generateSecret();
    pendingMfa.set(me.id, { secret, at: Date.now(), proven: me.mfa.enabled });
    json(res, 200, { secret, uri: provisioningUri(secret, me.username, "EzNAS") });
    return true;
  }

  if (path === "/api/mfa/enable" && method === "POST") {
    const b = await bodyOf(req);
    if (mfaAttempts.blocked(me.id)) throw new HttpError("Too many attempts. Try again in a few minutes.", 429);
    // Tied to the account that started it, so one person's enrolment can never
    // be completed onto somebody else's account.
    const pending = pendingMfa.get(me.id);
    if (!pending || Date.now() - pending.at > 10 * 60_000) {
      pendingMfa.delete(me.id);
      throw new Error("That enrolment expired. Start again.");
    }
    // Enabled since this enrolment began — from another tab, say — without
    // this one having proved anything.
    if (me.mfa.enabled && !pending.proven) {
      pendingMfa.delete(me.id);
      throw new Error("A second factor was turned on in the meantime. Start again.");
    }
    if (!verifyTotp(pending.secret, String(b.code ?? ""))) {
      mfaAttempts.fail(me.id);
      throw new Error("That code is not right. Check the clock on your phone and try again.");
    }
    const replaced = me.mfa.enabled;
    const codes = recoveryCodes();
    accounts.setMfa(me.id, pending.secret, codes);
    // The code that proved the enrolment is spent by it. Checking it through
    // the account records its step, so the same six digits, seen over a
    // shoulder, do not also sign somebody in.
    accounts.checkTotp(me.id, String(b.code ?? ""));
    pendingMfa.delete(me.id);
    mfaAttempts.clear(me.id);
    audit.note(replaced ? "mfa-replaced" : "mfa-enabled", me);
    // Shown once. Storing them in the clear to display later would defeat the
    // point of hashing them. Every other session this account has is ended:
    // they were opened without this second factor.
    json(res, 200, { ok: true, recovery: codes }, reissue(me, ctx.secure === true));
    return true;
  }

  if (path === "/api/mfa/disable" && method === "POST") {
    const b = await bodyOf(req);
    if (me.mfa.enabled) proveOwner(me, b, "turn this off");
    accounts.setMfa(me.id, null, []);
    pendingMfa.delete(me.id);
    audit.note("mfa-disabled", me);
    json(res, 200, { ok: true }, reissue(me, ctx.secure === true));
    return true;
  }

  /* --- the console's own mail server --- */

  if (path === "/api/console/smtp") {
    adminOnly(me);
    if (method === "GET") {
      json(res, 200, settings.smtpView());
      return true;
    }
    if (method === "PUT") {
      const b = await bodyOf(req);
      const next = smtpFrom(b);
      if (next.enabled) {
        const problem = smtp.problemWith(next);
        if (problem) throw new HttpError(problem, 400);
      }
      // A string sets the password, null removes it, anything else — absent,
      // empty — leaves the saved one alone, so editing the port does not mean
      // typing the password again.
      settings.setSmtp(
        next,
        b.password === null ? null : typeof b.password === "string" && b.password ? b.password : undefined,
      );
      audit.note("smtp-changed", me, next.enabled ? `${next.host}:${next.port}` : "switched off");
      json(res, 200, settings.smtpView());
      return true;
    }
  }

  if (path === "/api/console/smtp/test" && method === "POST") {
    adminOnly(me);
    const b = await bodyOf(req);
    /*
     * Tests what is on screen when the form sends it, so a mistake is found
     * before it is saved; with no host in the body, tests what is saved. The
     * saved password is used unless a new one was typed.
     */
    const draft = optStr(b, "host") ? smtpFrom(b) : settings.get().smtp;
    const saved = settings.smtpConfig();
    const cfg: smtp.SmtpConfig = {
      host: draft.host,
      port: draft.port,
      security: draft.security,
      user: draft.user || undefined,
      password: typeof b.password === "string" && b.password ? b.password : saved?.password,
      from: draft.from,
    };
    const to = optStr(b, "to") ? [str(b, "to")] : draft.to.length ? draft.to : settings.get().notify.recipients;
    if (!to.length) throw new Error("Say who to send the test to.");
    await smtp.send(cfg, {
      to,
      subject: "Test from EzNAS",
      text:
        "If you are reading this, the console can send mail by itself.\n\n" +
        "It will use this mail server first for notifications, and for the one a NAS cannot send: that it has stopped answering.",
    });
    json(res, 200, { ok: true, to });
    return true;
  }

  /* --- the weekly summary --- */

  if (path === "/api/console/digest" && method === "GET") {
    adminOnly(me);
    const text = watcher.digestText();
    json(res, 200, { mode: settings.get().notify.digest, lastSentAt: settings.get().digestSentAt || null, ...text });
    return true;
  }
  if (path === "/api/console/digest/send" && method === "POST") {
    adminOnly(me);
    // A look first, so the summary is of now rather than of a minute ago.
    await watcher.runNow();
    json(res, 200, { ok: true, ...(await watcher.sendDigest()) });
    return true;
  }

  /* --- updating this console itself --- */

  if (path === "/api/console/update") {
    if (method === "GET") {
      // Kept for ten minutes. GitHub allows 60 unauthenticated requests an hour
      // per address, and this is asked for by every browser that opens Settings.
      // "Check again" skips the wait — for an administrator, and not more than
      // once a minute: a viewer refreshing could otherwise spend the hour's
      // allowance for everyone.
      const fresh = url.searchParams.has("fresh") && isAdmin && (!updateCheck || Date.now() - updateCheck.at > 60_000);
      if (!updateCheck || Date.now() - updateCheck.at > 10 * 60_000 || fresh) {
        updateCheck = { at: Date.now(), value: await selfUpdate.check(VERSION) };
      }
      json(res, 200, { ...updateCheck.value, checkedAt: updateCheck.at });
      return true;
    }
    if (method === "POST") {
      const b = await bodyOf(req);
      const tag = str(b, "tag");
      // Streamed as it happens: an update that prints nothing for two minutes
      // while npm works is indistinguishable from one that has hung.
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      try {
        const release = await selfUpdate.apply(tag, (line) => res.write(`${line}\n`));
        updateCheck = null;
        audit.note("console-updated", me, `to ${release.tag}`);
        res.end("\nOK\n");
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        audit.note("console-update-failed", me, `${tag}: ${message}`);
        res.end(`\nFAILED: ${message}\n`);
      }
      return true;
    }
  }

  /*
   * Everything this console knows, as one file — and back again.
   *
   * The generated key file was the thing people were told to back up by
   * hand, beside a warning. This is the button instead: accounts, servers,
   * settings, events and the key, base64 inside one JSON document. It holds
   * encrypted credentials AND the key that decrypts them, so it is treated
   * like the API key itself: admin only, and the browser is told so.
   */
  if (path === "/api/console/export" && method === "GET") {
    /*
     * The one read that must not be a viewer's. This file holds the stored
     * API keys *and*, beside them, the key they are encrypted with — together
     * they are root on every NAS the console knows — plus every account's
     * password hash and the secret that signs sessions. "A viewer may read"
     * made it a download link for all of that.
     */
    adminOnly(me);
    const files: Record<string, string> = {};
    for (const [name, file] of Object.entries(exportable())) {
      if (existsSync(file)) files[name] = readFileSync(file).toString("base64");
    }
    /*
     * The key in force, wherever it lives. An install given SESSION_SECRET in
     * its environment has no key file, so its backup used to hold credentials
     * and nothing that could read them — found out on the day it was needed.
     */
    files[KEY_NAME] = Buffer.from(`${store.sessionSecret()}\n`, "utf8").toString("base64");
    audit.note("backup-exported", me, undefined, { method, path, status: 200 });
    json(
      res,
      200,
      {
        format: "eznas-backup",
        version: 2,
        exportedAt: new Date().toISOString(),
        consoleVersion: VERSION,
        keySource: store.secretSource(),
        files,
      },
      { "content-disposition": `attachment; filename="eznas-backup-${new Date().toISOString().slice(0, 10)}.json"` },
    );
    return true;
  }
  if (path === "/api/console/import" && method === "POST") {
    adminOnly(me);
    const b = await bodyOf(req, 8 * 1024 * 1024);
    if (b.format !== "eznas-backup" || typeof b.files !== "object" || !b.files) {
      throw new Error("That is not an EzNAS backup file.");
    }
    confirmed(b, "replace");
    // Everything is checked and prepared before the first byte is written:
    // a restore that stops halfway is worse than one that never started.
    const plan = planRestore(b.files as Record<string, unknown>);
    for (const [file, contents] of plan.writes) writeStateNow(file, contents);
    // Whatever is in memory now is the old state. Nothing may write it back
    // in the moment before the process ends — a sign-in's "last seen", a
    // notification check — or the restore is undone as it finishes.
    freezeState();
    audit.note(
      "backup-restored",
      me,
      `${plan.writes.length} files${plan.rekeyed ? ", re-encrypted for this console's key" : ""}`,
    );
    json(res, 200, { ok: true, written: plan.writes.length, rekeyed: plan.rekeyed, restarting: true });
    // The files on disk now disagree with what is in memory. A restart is
    // the only honest way back; the container comes back on its own.
    setTimeout(() => process.exit(0), 500);
    return true;
  }

  /* --- disk events --- */

  if (path === "/api/notify/test" && method === "POST") {
    const b = await bodyOf(req);
    const cfg = settings.get().notify;
    // Test the saved hook where one is named, so a masked token is still
    // testable; otherwise test exactly what is on screen.
    const saved = cfg.webhooks.find((w) => w.id === b.id);
    const hook = saved ?? (b as unknown as webhooks.Webhook);
    const problem = webhooks.validate(hook);
    if (problem) throw new HttpError(problem, 400);
    await webhooks.deliver(
      hook,
      {
        level: "info",
        category: "test",
        title: "Test from your NAS",
        detail: "If you are reading this on your phone, notifications are working.",
        server: store.get(url.searchParams.get("c"))?.name ?? "EzNAS",
      },
      cfg.greetName || undefined,
    );
    json(res, 200, { ok: true });
    return true;
  }

  if (path === "/api/events/check" && method === "POST") {
    await watcher.runNow();
    json(res, 200, { ok: true, events: settings.allEvents().length });
    return true;
  }

  if (path === "/api/events") {
    if (method === "GET") {
      json(res, 200, settings.allEvents());
      return true;
    }
    if (method === "POST") {
      settings.markSeen();
      json(res, 200, { ok: true });
      return true;
    }
    if (method === "DELETE") {
      settings.clearEvents();
      json(res, 200, { ok: true });
      return true;
    }
  }

  /*
   * The audit log — read-only, admin-only. A viewer who could read it would
   * see every admin's writes, which is more than the role allows anywhere
   * else; a non-admin asking for it is treated the same way as asking to
   * change anything.
   */
  if (path === "/api/audit" && method === "GET") {
    if (me.role !== "admin") {
      json(res, 403, { error: "Admins only." });
      return true;
    }
    const limit = Number(url.searchParams.get("limit")) || 200;
    json(res, 200, audit.tail(limit));
    return true;
  }

  /* --- the lock on stored credentials --- */

  if (path === "/api/console/lock") {
    if (method === "GET") {
      const state = store.lockState();
      // What is wrong with the key file is for whoever can fix it.
      json(res, 200, me.role === "admin" ? state : { ...state, keyWarning: null, keySource: undefined });
      return true;
    }
    adminOnly(me);
    const b = await bodyOf(req);
    // The session is not proof of who is typing: turning the lock off, or
    // choosing its passphrase, is exactly what someone at an unlocked laptop
    // would do.
    const password = typeof b.currentPassword === "string" ? b.currentPassword : "";
    if (unlockAttempts.blocked(me.id)) throw new HttpError("Too many attempts. Try again in a few minutes.", 429);
    if (!password || accounts.authenticate(me.username, password)?.id !== me.id) {
      unlockAttempts.fail(me.id);
      throw new Error("Enter your own account password to change the lock.");
    }
    if (method === "POST") {
      store.enableLock(str(b, "passphrase"));
      audit.note("lock-enabled", me, "stored NAS credentials now need a passphrase after a restart");
      json(res, 200, store.lockState());
      return true;
    }
    if (method === "PUT") {
      try {
        store.changePassphrase(str(b, "passphrase"), str(b, "newPassphrase"));
      } catch (e) {
        unlockAttempts.fail(me.id);
        throw e;
      }
      audit.note("lock-passphrase-changed", me);
      json(res, 200, store.lockState());
      return true;
    }
    if (method === "DELETE") {
      store.disableLock();
      audit.note("lock-disabled", me, "stored NAS credentials are sealed with the console's own key again");
      json(res, 200, store.lockState());
      return true;
    }
  }

  if (path === "/api/console/unlock" && method === "POST") {
    adminOnly(me);
    // Counted per account and for the console as a whole: the passphrase is
    // one secret, however many administrators there are to guess it through.
    if (unlockAttempts.blocked(me.id) || unlockAttempts.blocked("*")) {
      throw new HttpError("Too many wrong passphrases. Try again in a few minutes.", 429);
    }
    const b = await bodyOf(req);
    try {
      store.unlock(str(b, "passphrase"));
    } catch (e) {
      unlockAttempts.fail("*");
      if (unlockAttempts.fail(me.id))
        audit.note("unlock-paused", me, "unlocking paused after repeated wrong passphrases");
      audit.note("unlock-failed", me);
      throw e;
    }
    unlockAttempts.clear(me.id);
    audit.note("unlocked", me);
    json(res, 200, store.lockState());
    return true;
  }

  if (path === "/api/console/rekey" && method === "POST") {
    adminOnly(me);
    const b = await bodyOf(req);
    confirmed(b, "new key");
    const password = typeof b.currentPassword === "string" ? b.currentPassword : "";
    if (!password || accounts.authenticate(me.username, password)?.id !== me.id) {
      throw new Error("Enter your own account password to replace the encryption key.");
    }
    const files = exportable();
    const done = store.rekey([files["connections.json"], files["accounts.json"], files["settings.json"]]);
    audit.note("rekeyed", me, `${done.values} stored secrets sealed with a new key`);
    json(res, 200, { ok: true, ...done, restarting: true });
    // Every module still holds what it loaded, sealed with the old key, and
    // sessions were signed with it. A restart is the only honest way on.
    setTimeout(() => process.exit(0), 500);
    return true;
  }

  /* --- connections (settings) --- */

  if (path === "/api/connections") {
    if (method === "GET") {
      // A viewer needs to know which servers there are and whether they
      // answer, and the address for links to apps. The certificate pin and
      // what the API key may do are the administrator's business.
      json(
        res,
        200,
        store
          .all()
          .map(store.publicView)
          .map((c) => (me.role === "admin" ? c : { ...c, fingerprint: null, keyInfo: null, hasSudo: false })),
      );
      return true;
    }
    if (method === "POST") {
      const b = await bodyOf(req);
      const target = normaliseUrl(str(b, "url"));
      const fingerprint = optStr(b, "fingerprint") ?? null;
      const allowInsecure = b.allowInsecure === true;
      // Before anything is saved, and so before the key is ever sent there.
      const problem = store.transportProblem(target, fingerprint, allowInsecure);
      if (problem) throw new HttpError(problem, 400);
      const conn = store.add({
        name: str(b, "name"),
        url: target,
        apiKey: str(b, "apiKey"),
        fingerprint,
        sudoPassword: optStr(b, "sudoPassword"),
        // Kept only where it is what lets this server connect at all.
        allowInsecure: allowInsecure && store.insecureKind(target, fingerprint) !== null,
      });
      audit.note("server-added", me, `${conn.name}${conn.allowInsecure ? " (unverified link accepted)" : ""}`);
      await learnAboutKey(conn.id);
      json(res, 200, store.publicView(store.get(conn.id) ?? conn));
      return true;
    }
  }

  if (path === "/api/connections/test" && method === "POST") {
    const b = await bodyOf(req);
    const target = normaliseUrl(str(b, "url"));
    const [result, certificate] = await Promise.all([
      store.test({
        url: target,
        apiKey: str(b, "apiKey"),
        fingerprint: optStr(b, "fingerprint") ?? null,
        allowInsecure: b.allowInsecure === true,
      }),
      // Alongside the result, so the form can offer to pin what it just
      // reached without a second round trip. A probe failure is not a test
      // failure: the test itself already said whether the NAS answered.
      probeCertificate(target).catch(() => null),
    ]);
    json(res, 200, { ...result, certificate });
    return true;
  }

  /*
   * What certificate is at an address — before there is an API key, so the
   * first-run wizard can show it and offer to pin it. Trust-on-first-use is
   * only trust if the operator sees what they are trusting.
   */
  if (path === "/api/connections/certificate" && method === "POST") {
    const b = await bodyOf(req);
    json(res, 200, await probeCertificate(normaliseUrl(str(b, "url"))));
    return true;
  }

  /*
   * A guess at where the NAS is, for a console that runs on it. Each
   * candidate is probed so the wizard can say "a TrueNAS certificate for
   * truenas.local answered at 192.168.1.10" rather than offering a bare
   * gateway address. Probes run in parallel and failures are dropped.
   */
  if (path === "/api/setup/discover" && method === "GET") {
    const found = await Promise.all(
      candidateHosts().map(async (host) => ({
        host,
        certificate: await probeCertificate(`wss://${host}/api/current`, 2_500).catch(() => null),
      })),
    );
    json(res, 200, { candidates: found });
    return true;
  }

  const keyMatch = /^\/api\/connections\/([^/]+)\/(rotate-key|inspect)$/.exec(path);
  if (keyMatch && method === "POST") {
    adminOnly(me);
    const conn = store.all().find((c) => c.id === keyMatch[1]);
    if (!conn) throw new HttpError("No such server.", 404);
    if (keyMatch[2] === "inspect") {
      const info = await store.refreshKeyInfo(conn.id);
      json(res, 200, { keyInfo: info });
      return true;
    }
    const b = await bodyOf(req);
    confirmed(b, conn.name);
    try {
      const done = await store.rotateKey(conn.id);
      audit.note("key-rotated", me, `${conn.name}${done.oldKeyRemoved ? "" : " (old key not removed)"}`);
      json(res, 200, { ...done, connection: store.publicView(conn) });
    } catch (e) {
      audit.note("key-rotation-failed", me, conn.name);
      throw e;
    }
    return true;
  }

  const connMatch = /^\/api\/connections\/([^/]+)$/.exec(path);
  if (connMatch) {
    const id = connMatch[1];
    if (method === "PUT") {
      const b = await bodyOf(req);
      const existing = store.all().find((c) => c.id === id);
      if (!existing) throw new HttpError("No such server.", 404);
      const address = b.url ? normaliseUrl(String(b.url)) : undefined;
      const fingerprint = b.fingerprint === undefined ? undefined : (optStr(b, "fingerprint") ?? null);
      const allowInsecure = typeof b.allowInsecure === "boolean" ? b.allowInsecure : undefined;
      /*
       * A server saved before this rule existed keeps working as it is. The
       * rule applies when the address, the pin or the key changes — which is
       * when a key would be sent somewhere it has not been sent before.
       */
      const nextUrl = address ?? existing.url;
      const nextPin = fingerprint === undefined ? existing.fingerprint : fingerprint;
      const touched =
        (address !== undefined && address !== existing.url) ||
        (fingerprint !== undefined && fingerprint !== existing.fingerprint) ||
        allowInsecure === false ||
        !!optStr(b, "apiKey");
      if (touched) {
        const problem = store.transportProblem(nextUrl, nextPin, allowInsecure ?? existing.allowInsecure);
        if (problem) throw new HttpError(problem, 400);
      }
      const hadKey = !!optStr(b, "apiKey");
      const conn = store.update(id, {
        name: optStr(b, "name"),
        url: address,
        apiKey: optStr(b, "apiKey"),
        fingerprint,
        // Explicit null clears the stored password; absent leaves it alone.
        sudoPassword: b.sudoPassword === null ? null : optStr(b, "sudoPassword"),
        isDefault: b.isDefault === true,
        allowInsecure:
          allowInsecure === undefined ? undefined : allowInsecure && store.insecureKind(nextUrl, nextPin) !== null,
      });
      if (hadKey || address !== undefined) audit.note("server-changed", me, conn.name);
      if (hadKey) await learnAboutKey(conn.id);
      json(res, 200, store.publicView(conn));
      return true;
    }
    if (method === "DELETE") {
      const existing = store.all().find((c) => c.id === id);
      if (!existing) throw new HttpError("No such server.", 404);
      // The name typed back, checked here and not only in the dialog: removing
      // a server throws away the only copy of its key this console has.
      confirmed(await bodyOf(req), existing.name);
      store.remove(id);
      audit.note("server-removed", me, existing.name);
      json(res, 200, { ok: true });
      return true;
    }
  }

  return false;
}

/** Wrong passphrases, and wrong passwords on the routes that change the lock. */
const unlockAttempts = new AttemptLimiter(5, 15 * 60_000);

/**
 * Ask the NAS whose key was just saved and when it runs out — but not for
 * long: the server is saved either way, and a NAS that is slow to answer is
 * no reason to keep the form waiting.
 */
async function learnAboutKey(id: string): Promise<void> {
  if (store.locked()) return;
  await Promise.race([
    store.refreshKeyInfo(id).catch(() => null),
    new Promise((resolve) => setTimeout(resolve, 4_000).unref()),
  ]);
}

/** Accept what people paste — an address, https://…, or a full ws:// URL. */
function normaliseUrl(input: string): string {
  let u = input.trim();
  if (!/^[a-z]+:\/\//i.test(u)) u = `wss://${u}`;
  u = u.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
  if (!/\/api\/current$/.test(u)) u = `${u.replace(/\/+$/, "")}/api/current`;
  return u;
}

const KEY_NAME = "connections.json.key";

/** The mail settings a request describes, tidied. */
function smtpFrom(b: Record<string, unknown>) {
  const security = String(b.security ?? "starttls");
  const list = Array.isArray(b.to) ? b.to : typeof b.to === "string" ? b.to.split(/[,;\s]+/) : [];
  const to = [...new Set(list.map((a) => String(a).trim()).filter(Boolean))].slice(0, 20);
  for (const a of to) if (!smtp.validAddress(a)) throw new Error(`"${a}" does not look like an e-mail address.`);
  return {
    enabled: b.enabled !== false,
    host: String(b.host ?? "")
      .trim()
      .slice(0, 253),
    port: Math.trunc(Number(b.port)) || (security === "tls" ? 465 : 587),
    security: (["tls", "starttls", "none"].includes(security) ? security : "starttls") as smtp.SmtpSecurity,
    user: String(b.user ?? "")
      .trim()
      .slice(0, 256),
    from: String(b.from ?? "").trim(),
    to,
  };
}

/**
 * What a restore will write, after checking that it can be used.
 *
 * A backup's credentials are encrypted under the secret of the console that
 * made it. This console may have a different one — set in its environment,
 * where it wins over any key file. Writing the backup's files as they are
 * then replaces servers that connect with servers that cannot be read, and
 * accounts whose second factor can no longer be checked. So: when the secrets
 * differ and the backup carries its key, everything is decrypted with that
 * and encrypted again for this console. When they differ and it does not,
 * the restore is refused with the reason, before anything is touched.
 */
export function planRestore(
  files: Record<string, unknown>,
  env: { secretFromEnvironment?: string; currentSecret?: string } = {},
): { writes: Array<[string, Buffer]>; rekeyed: boolean } {
  const allowed = exportable();
  const given = new Map<string, Buffer>();
  for (const [name, encoded] of Object.entries(files)) {
    if (!allowed[name] || typeof encoded !== "string") continue;
    given.set(name, Buffer.from(encoded, "base64"));
  }
  if (!given.size) throw new Error("That backup has nothing in it this console can restore.");

  const parse = (name: string): unknown => {
    const buf = given.get(name);
    if (!buf) return undefined;
    try {
      return JSON.parse(buf.toString("utf8"));
    } catch {
      throw new Error(`The backup's ${name} is damaged and cannot be read. Nothing was changed.`);
    }
  };
  const conns = parse("connections.json");
  const accts = parse("accounts.json");
  const prefs = parse("settings.json");
  parse("events.json");
  if (conns !== undefined && !Array.isArray(conns))
    throw new Error("The backup's list of servers is not a list. Nothing was changed.");
  if (accts !== undefined) {
    const list = Array.isArray(accts) ? (accts as Array<Record<string, unknown>>) : [];
    if (!list.some((a) => a?.role === "admin" && typeof a.hash === "string")) {
      throw new Error(
        "The backup has no administrator account in it, so nobody could sign in afterwards. Nothing was changed.",
      );
    }
  }

  // EZNAS_KEY_FILE outranks SESSION_SECRET and is never replaced by a restore:
  // with it set, the key in force afterwards is the one in force now.
  const keyFilePinned = env.secretFromEnvironment === undefined && !!process.env.EZNAS_KEY_FILE?.trim();
  const envSecret = keyFilePinned
    ? (env.currentSecret ?? store.sessionSecret())
    : (env.secretFromEnvironment ?? process.env.SESSION_SECRET)?.trim() || undefined;
  const backupSecret = given.get(KEY_NAME)?.toString("utf8").trim() || undefined;
  const current = env.currentSecret ?? store.sessionSecret();
  // What will be in force after the restart: the environment if it sets one,
  // else the backup's key once written, else the key already here.
  const after = envSecret ?? backupSecret ?? current;

  const blobs: Array<{ holder: Record<string, unknown>; field: string; what: string; prefix?: string }> = [];
  const blobOf = (x: (typeof blobs)[number]): string => String(x.holder[x.field]).slice(x.prefix?.length ?? 0);
  for (const c of (conns as Array<Record<string, unknown>> | undefined) ?? []) {
    if (typeof c?.apiKeyEnc === "string" && c.apiKeyEnc)
      blobs.push({ holder: c, field: "apiKeyEnc", what: `the API key for ${String(c.name)}` });
    if (typeof c?.sudoEnc === "string" && c.sudoEnc)
      blobs.push({ holder: c, field: "sudoEnc", what: `the password for ${String(c.name)}` });
  }
  for (const a of (accts as Array<Record<string, unknown>> | undefined) ?? []) {
    const mfa = a?.mfa as Record<string, unknown> | undefined;
    if (mfa && typeof mfa.secretEnc === "string" && mfa.secretEnc)
      blobs.push({ holder: mfa, field: "secretEnc", what: `the second factor of ${String(a.username)}` });
  }
  if (prefs && typeof prefs === "object") {
    const p = prefs as Record<string, Record<string, unknown> | undefined>;
    if (typeof p.smtp?.passwordEnc === "string" && p.smtp.passwordEnc)
      blobs.push({ holder: p.smtp, field: "passwordEnc", what: "the mail password" });
    if (typeof p.mfa?.secretEnc === "string" && p.mfa.secretEnc)
      blobs.push({ holder: p.mfa, field: "secretEnc", what: "the old shared second factor" });
    // Notification targets are sealed as `enc:<blob>`; one still in the clear
    // from an older build needs nothing done to it.
    const hooks = (p.notify as { webhooks?: unknown } | undefined)?.webhooks;
    for (const hook of Array.isArray(hooks) ? (hooks as Array<Record<string, unknown>>) : []) {
      for (const field of ["url", "botToken", "topic"]) {
        const value = hook?.[field];
        if (typeof value === "string" && value.startsWith("enc:"))
          blobs.push({ holder: hook, field, what: "a notification target", prefix: "enc:" });
      }
    }
  }

  let rekeyed = false;
  const unreadable = blobs.filter((x) => !store.decryptsUnder(blobOf(x), after));
  if (unreadable.length) {
    if (!backupSecret || after !== current) {
      throw new Error(
        `This backup cannot be used here: ${unreadable[0].what} was encrypted with a different secret than this console ` +
          `runs with${backupSecret ? "" : ", and the backup does not include its key"}. ` +
          (envSecret
            ? "Set SESSION_SECRET to the value the other console had, or remove it so the backup's own key is used, and try again. "
            : "") +
          "Nothing was changed.",
      );
    }
    // The environment's secret is in force and will stay so; make the
    // backup's contents readable under it.
    for (const x of blobs) {
      try {
        x.holder[x.field] = (x.prefix ?? "") + store.reencryptFrom(blobOf(x), backupSecret);
      } catch {
        throw new Error(
          `This backup cannot be used: ${x.what} cannot be read even with the backup's own key. Nothing was changed.`,
        );
      }
    }
    rekeyed = true;
  }

  const writes: Array<[string, Buffer]> = [];
  for (const [name, buf] of given) {
    if (name === KEY_NAME) {
      // Written only where it will be the key in force. Beside an
      // environment secret it would be ignored — and misleading.
      if (!envSecret) writes.push([allowed[name], buf]);
      continue;
    }
    const edited =
      rekeyed && name === "connections.json"
        ? conns
        : rekeyed && name === "accounts.json"
          ? accts
          : rekeyed && name === "settings.json"
            ? prefs
            : null;
    writes.push([allowed[name], edited ? Buffer.from(JSON.stringify(edited, null, 2), "utf8") : buf]);
  }
  return { writes, rekeyed };
}

/** The files that make up an installation's state, by the names the backup uses. */
function exportable(): Record<string, string> {
  const connections = dataFile("DATA_FILE", "connections.json");
  return {
    "connections.json": connections,
    "connections.json.key": `${connections}.key`,
    // The data key, wrapped under the lock's passphrase. Useless without it,
    // and the only thing that opens credentials sealed while the lock is on.
    "connections.json.lock": `${connections}.lock`,
    "accounts.json": dataFile("ACCOUNTS_FILE", "accounts.json"),
    "settings.json": dataFile("SETTINGS_FILE", "settings.json"),
    "events.json": dataFile("EVENTS_FILE", "events.json"),
  };
}
