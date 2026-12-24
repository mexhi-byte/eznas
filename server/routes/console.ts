import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { dataFile } from "../paths.js";
import { confirmed, HttpError } from "../http.js";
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
const pendingMfa = new Map<string, { secret: string; at: number }>();

/** What only an administrator may ask for, even as a read. */
function adminOnly(me: { role: string }): void {
  if (me.role !== "admin") throw new HttpError("Only an administrator can do that.", 403);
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
      json(
        res,
        200,
        accounts.publicView(
          accounts.create({
            username: str(b, "username"),
            password: str(b, "password"),
            role: b.role === "viewer" ? "viewer" : "admin",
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
        const w = (n.watch ?? {}) as Record<string, unknown>;
        const bool = (k: keyof typeof current.watch) => (w[k] === undefined ? current.watch[k] : w[k] === true);
        const num = (k: "capacityPercent" | "temperatureC", lo: number, hi: number) =>
          w[k] === undefined ? current.watch[k] : Math.min(hi, Math.max(lo, Number(w[k]) || current.watch[k]));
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
            reachability: bool("reachability"),
          },
          greetName: n.greetName === undefined ? current.greetName : String(n.greetName).trim().slice(0, 40),
          webhooks: Array.isArray(n.webhooks)
            ? (n.webhooks as Array<Record<string, unknown>>).map((w) => {
                const existing = current.webhooks.find((x) => x.id === w.id);
                const problem = webhooks.validate(w as never);
                if (problem) throw new Error(problem);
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
    // The secret is handed out once, here, so it can be shown as a QR code. It
    // is only persisted when a valid code proves the app holds the same one.
    const secret = generateSecret();
    pendingMfa.set(me.id, { secret, at: Date.now() });
    json(res, 200, { secret, uri: provisioningUri(secret, me.username, "TrueNAS console") });
    return true;
  }

  if (path === "/api/mfa/enable" && method === "POST") {
    const b = await bodyOf(req);
    // Tied to the account that started it, so one person's enrolment can never
    // be completed onto somebody else's account.
    const pending = pendingMfa.get(me.id);
    if (!pending || Date.now() - pending.at > 10 * 60_000) {
      pendingMfa.delete(me.id);
      throw new Error("That enrolment expired. Start again.");
    }
    if (!verifyTotp(pending.secret, String(b.code ?? ""))) {
      throw new Error("That code is not right. Check the clock on your phone and try again.");
    }
    const codes = recoveryCodes();
    accounts.setMfa(me.id, pending.secret, codes);
    pendingMfa.delete(me.id);
    // Shown once. Storing them in the clear to display later would defeat the
    // point of hashing them.
    json(res, 200, { ok: true, recovery: codes });
    return true;
  }

  if (path === "/api/mfa/disable" && method === "POST") {
    const b = await bodyOf(req);
    const secret = accounts.mfaSecret(me);
    const code = String(b.code ?? "");
    if (me.mfa.enabled && !(secret && verifyTotp(secret, code)) && !accounts.consumeRecovery(me.id, code)) {
      throw new Error("Enter a current code to turn this off.");
    }
    accounts.setMfa(me.id, null, []);
    json(res, 200, { ok: true });
    return true;
  }

  /* --- updating this console itself --- */

  if (path === "/api/console/update") {
    if (method === "GET") {
      // Kept for ten minutes. GitHub allows 60 unauthenticated requests an hour
      // per address, and this is asked for by every browser that opens Settings.
      if (!updateCheck || Date.now() - updateCheck.at > 10 * 60_000 || url.searchParams.has("fresh")) {
        updateCheck = { at: Date.now(), value: await selfUpdate.check(VERSION) };
      }
      json(res, 200, updateCheck.value);
      return true;
    }
    if (method === "POST") {
      const b = await bodyOf(req);
      const tag = str(b, "tag");
      // Streamed as it happens: an update that prints nothing for two minutes
      // while npm works is indistinguishable from one that has hung.
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      try {
        await selfUpdate.apply(tag, (line) => res.write(`${line}\n`));
        res.end("\nOK\n");
      } catch (e) {
        res.end(`\nFAILED: ${e instanceof Error ? e.message : String(e)}\n`);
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
    json(
      res,
      200,
      { format: "eznas-backup", version: 1, exportedAt: new Date().toISOString(), files },
      { "content-disposition": `attachment; filename="eznas-backup-${new Date().toISOString().slice(0, 10)}.json"` },
    );
    return true;
  }
  if (path === "/api/console/import" && method === "POST") {
    const b = await bodyOf(req);
    if (b.format !== "eznas-backup" || typeof b.files !== "object" || !b.files) {
      throw new Error("That is not an EzNAS backup file.");
    }
    confirmed(b, "replace");
    const allowed = exportable();
    let written = 0;
    for (const [name, encoded] of Object.entries(b.files as Record<string, unknown>)) {
      const file = allowed[name];
      if (!file || typeof encoded !== "string") continue;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, Buffer.from(encoded, "base64"), { mode: 0o600 });
      written++;
    }
    json(res, 200, { ok: true, written, restarting: true });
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
    if (problem) throw new Error(problem);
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

  /* --- connections (settings) --- */

  if (path === "/api/connections") {
    if (method === "GET") {
      json(res, 200, store.all().map(store.publicView));
      return true;
    }
    if (method === "POST") {
      const b = await bodyOf(req);
      const conn = store.add({
        name: str(b, "name"),
        url: normaliseUrl(str(b, "url")),
        apiKey: str(b, "apiKey"),
        fingerprint: optStr(b, "fingerprint") ?? null,
        sudoPassword: optStr(b, "sudoPassword"),
      });
      json(res, 200, store.publicView(conn));
      return true;
    }
  }

  if (path === "/api/connections/test" && method === "POST") {
    const b = await bodyOf(req);
    const target = normaliseUrl(str(b, "url"));
    const [result, certificate] = await Promise.all([
      store.test({ url: target, apiKey: str(b, "apiKey"), fingerprint: optStr(b, "fingerprint") ?? null }),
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

  const connMatch = /^\/api\/connections\/([^/]+)$/.exec(path);
  if (connMatch) {
    const id = connMatch[1];
    if (method === "PUT") {
      const b = await bodyOf(req);
      const conn = store.update(id, {
        name: optStr(b, "name"),
        url: b.url ? normaliseUrl(String(b.url)) : undefined,
        apiKey: optStr(b, "apiKey"),
        fingerprint: b.fingerprint === undefined ? undefined : (optStr(b, "fingerprint") ?? null),
        // Explicit null clears the stored password; absent leaves it alone.
        sudoPassword: b.sudoPassword === null ? null : optStr(b, "sudoPassword"),
        isDefault: b.isDefault === true,
      });
      json(res, 200, store.publicView(conn));
      return true;
    }
    if (method === "DELETE") {
      store.remove(id);
      json(res, 200, { ok: true });
      return true;
    }
  }

  return false;
}

/** Accept what people paste — an address, https://…, or a full ws:// URL. */
function normaliseUrl(input: string): string {
  let u = input.trim();
  if (!/^[a-z]+:\/\//i.test(u)) u = `wss://${u}`;
  u = u.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
  if (!/\/api\/current$/.test(u)) u = `${u.replace(/\/+$/, "")}/api/current`;
  return u;
}

/** The files that make up an installation's state, by the names the backup uses. */
function exportable(): Record<string, string> {
  const connections = dataFile("DATA_FILE", "connections.json");
  return {
    "connections.json": connections,
    "connections.json.key": `${connections}.key`,
    "accounts.json": dataFile("ACCOUNTS_FILE", "accounts.json"),
    "settings.json": dataFile("SETTINGS_FILE", "settings.json"),
    "events.json": dataFile("EVENTS_FILE", "events.json"),
  };
}
