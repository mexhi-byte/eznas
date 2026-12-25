import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import type { Realtime, TrueNas } from "./truenas.js";
import * as store from "./store.js";
import * as settings from "./settings.js";
import * as watcher from "./monitors.js";
import * as audit from "./audit.js";
import { handleUpgrade } from "./shell.js";
import {
  clearedCookie,
  cookieHeader,
  COOKIE,
  issue,
  read as readSessionCookie,
  readCookie,
  revoke as revokeSession,
} from "./auth.js";
import * as accounts from "./accounts.js";
import { scopeOf } from "./scopes.js";
import { CHANNEL, VERSION } from "./version.js";

export { VERSION };
import {
  acceptableWriteType,
  AttemptLimiter,
  bodyOf,
  clientAddress,
  json,
  reachedOverHttps,
  sameOrigin,
  SECURITY_HEADERS,
  selfServiceWrite,
  proxyTrust,
  statusForError,
} from "./http.js";
import { handleFileRoutes } from "./routes/files.js";
import { handleShareRoutes } from "./routes/shares.js";
import { handleConsoleRoutes } from "./routes/console.js";
import { handleAppRoutes } from "./routes/apps.js";
import { handleNasUserRoutes } from "./routes/nas-users.js";
import { handleStorageRoutes } from "./routes/storage.js";
import { handleDiskRoutes } from "./routes/disks.js";
import { handleSnapshotRoutes } from "./routes/snapshots.js";
import { handleNetworkRoutes } from "./routes/network.js";
import { handleSystemRoutes } from "./routes/system.js";
import { handleSafetyRoutes } from "./routes/safety.js";

// 8080, not 80: the same number the Dockerfile, the Vite proxy and the docs
// use, and one that does not need root to bind on a laptop.
const PORT = Number(process.env.PORT ?? 8080);

const WEB_ROOT = join(process.cwd(), "dist", "web");

store.init();
settings.load();
accounts.init(settings.get().mfa);
settings.loadEvents();
watcher.start();

/* ------------------------------------------------------------------ helpers */

/*
 * Sign-in is limited by where the attempts come from *and* by who they are
 * aimed at. By address alone, anyone able to vary their address — or, behind
 * a proxy, a header — had unlimited guesses at one account, six-digit code
 * included. The per-account limit is looser, so somebody guessing at "admin"
 * from elsewhere slows the real owner down rather than locking them out for
 * long, and it is keyed on the name as typed, known or not, so it says
 * nothing about which names exist.
 */
const byAddress = new AttemptLimiter(8, 15 * 60_000);
const byAccount = new AttemptLimiter(20, 15 * 60_000);
/** The names each address has failed against, so one account's success does not excuse guesses at another. */
const failedNames = new Map<string, Set<string>>();
setInterval(() => {
  for (const ip of failedNames.keys()) if (!byAddress.has(ip)) failedNames.delete(ip);
}, 60_000).unref();
const accountKey = (username: unknown): string =>
  String(username ?? "")
    .trim()
    .toLowerCase()
    .slice(0, 64);

/** The session a request carries, if any. */
const readSession = (req: IncomingMessage) => readSessionCookie(readCookie(req.headers.cookie, COOKIE));
/** The account a request is signed in as — undefined once its sessions have been ended. */
const accountFor = (req: IncomingMessage) => accounts.forSession(readSession(req));

const PROXY = proxyTrust(process.env.TRUST_PROXY);
const TRUST_PROXY = PROXY.trusted;
const clientIp = (req: IncomingMessage): string => clientAddress(req.headers, req.socket.remoteAddress, PROXY);

/** The NAS this request is about, chosen by ?c= and falling back to the default. */
function nasFor(url: URL): TrueNas {
  const conn = store.get(url.searchParams.get("c"));
  if (!conn) throw new Error("No TrueNAS server is configured yet. Add one under Settings.");
  return store.clientFor(conn);
}

async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const path = url.pathname;
  if (!path.startsWith("/api/")) return false;
  const method = req.method ?? "GET";

  /*
   * Writes must come from this console's own pages, in one of the two shapes
   * its client sends. Checked before anything else, including sign-in: a
   * cross-site sign-in form is how a session gets planted in someone's
   * browser.
   */
  if (method !== "GET" && method !== "HEAD") {
    if (!sameOrigin(req.headers, TRUST_PROXY)) {
      json(res, 403, {
        error:
          "This request came from a different site than the console is served from, so it was refused. " +
          "If the console is behind a reverse proxy, set TRUST_PROXY=1 and make sure the proxy passes " +
          "x-forwarded-host.",
      });
      return true;
    }
    if (!acceptableWriteType(req.headers["content-type"])) {
      json(res, 415, { error: "Send JSON. This console does not accept form posts." });
      return true;
    }
  }

  /* --- unauthenticated --- */
  if (path === "/api/session") {
    const who = accountFor(req);
    json(res, 200, {
      authenticated: !!who,
      username: who?.username ?? null,
      role: who?.role ?? null,
      // So the console can put the change in front of the person rather than
      // letting them find out by having everything they try refused.
      mustChangePassword: who?.mustChangePassword === true,
      accountId: who?.id ?? null,
      // The folders this account is confined to, so the file browser can open
      // in one of them rather than on a page of refusals.
      folders: who ? scopeOf(who) : [],
      // The sign-in page needs the theme before there is a session, or it
      // flashes the default theme and then repaints.
      theme: settings.get().theme,
      version: VERSION,
      channel: CHANNEL,
    });
    return true;
  }

  if (path === "/api/login" && method === "POST") {
    const ip = clientIp(req);
    if (byAddress.blocked(ip)) {
      json(res, 429, { error: "Too many attempts. Try again in a few minutes." });
      return true;
    }
    const body = await bodyOf(req);
    const name = accountKey(body.username);
    // For the audit line: a sign-in arrives with no session, so without this
    // the log said somebody signed in (or failed to) and never who.
    (res as { auditName?: string }).auditName = String(name)
      .replace(/[^\x20-\x7e]/g, "?")
      .slice(0, 64);
    if (byAccount.blocked(name)) {
      json(res, 429, { error: "Too many attempts. Try again in a few minutes." });
      return true;
    }
    const failed = (): void => {
      // Both, always: a wrong password and a wrong code are the same kind of
      // guess, and one counter that a right password reset would let the
      // second factor be guessed at without limit.
      const lockedAddress = byAddress.fail(ip);
      const lockedAccount = byAccount.fail(name);
      if (failedNames.size < 50_000) failedNames.set(ip, (failedNames.get(ip) ?? new Set()).add(name));
      if (lockedAddress || lockedAccount) {
        audit.note(
          "login-locked",
          null,
          lockedAccount
            ? `sign-in to "${name}" paused after repeated failures`
            : `sign-in from ${ip} paused after repeated failures`,
          { method, path, status: 429 },
        );
      }
    };
    const account = accounts.authenticate(String(body.username ?? ""), String(body.password ?? ""));
    if (!account) {
      failed();
      // One message for both halves, so this cannot be used to find out which
      // usernames exist.
      json(res, 401, { error: "That username and password do not match." });
      return true;
    }

    if (account.mfa.enabled) {
      const code = String(body.code ?? "").trim();
      if (!code) {
        // Not an error: the password was right and the client now needs to ask
        // for the code. Saying so plainly avoids a second password prompt.
        json(res, 401, { error: "Enter the code from your authenticator app.", mfaRequired: true });
        return true;
      }
      /*
       * A code is used up when it is accepted, and a recovery code is tried
       * whenever the authenticator code is not right — including when the
       * authenticator's secret can no longer be read at all, which used to
       * throw before the recovery codes were looked at.
       */
      if (!accounts.checkSecondFactor(account.id, code)) {
        failed();
        json(res, 401, { error: "That code is not right.", mfaRequired: true });
        return true;
      }
    }

    // This account's own count, and this address's — but only if the address
    // was not also busy failing at somebody else: signing in as yourself
    // between guesses at the administrator must not wipe the slate.
    byAccount.clear(name);
    const others = [...(failedNames.get(ip) ?? [])].filter((n) => n !== name);
    if (!others.length) {
      byAddress.clear(ip);
      failedNames.delete(ip);
    }
    accounts.touch(account.id);
    json(
      res,
      200,
      { ok: true, username: account.username, role: account.role },
      {
        "set-cookie": cookieHeader(
          issue(account.id, accounts.epochOf(account)),
          reachedOverHttps(req.headers, TRUST_PROXY),
        ),
      },
    );
    return true;
  }

  if (path === "/api/logout" && method === "POST") {
    // Ended here, not just forgotten by the browser: a copy of the cookie
    // stops working too.
    revokeSession(readCookie(req.headers.cookie, COOKIE));
    json(res, 200, { ok: true }, { "set-cookie": clearedCookie(reachedOverHttps(req.headers, TRUST_PROXY)) });
    return true;
  }

  const me = accountFor(req);
  if (!me) {
    json(res, 401, { error: "Not signed in." });
    return true;
  }

  /*
   * A viewer may look, and nothing else.
   *
   * Enforced here rather than by hiding buttons: the browser is not a security
   * boundary, and anyone who can open devtools can call the API directly. The
   * rule is deliberately blunt — every method that is not a read is refused —
   * because an allow-list of safe writes is a list somebody has to remember to
   * extend every time a route is added, and forgetting is silent.
   */
  if (me.role !== "admin" && method !== "GET" && !selfServiceWrite(path, method, me.id)) {
    json(res, 403, { error: "This account can view the console but not change anything." });
    return true;
  }

  /*
   * An account still using the password the console generated may do one thing.
   *
   * Enforced here rather than by showing a dialog, for the same reason the
   * viewer rule is: the browser is not a boundary. A generated password that
   * is never changed is a credential sitting in a log file and in whatever
   * scrollback or terminal history the install left behind.
   *
   * Reads are allowed so the console still renders — a change-password form on
   * an otherwise blank page is harder to act on than one on the page it
   * belongs to.
   */
  if (
    me.mustChangePassword &&
    // Reads are allowed, except the one read that hands over everything: the
    // backup, with every key and hash in it.
    (method !== "GET" || path === "/api/console/export") &&
    !(path === `/api/accounts/${me.id}` && method === "PUT")
  ) {
    json(res, 403, {
      error: "Change the password this console generated before doing anything else with it.",
      mustChangePassword: true,
    });
    return true;
  }

  /*
   * The console's own routes: accounts, settings, servers, its updates.
   * These need no NAS, and the first-run setup depends on that — a console
   * with no server yet still has to let you add one.
   */
  const secure = reachedOverHttps(req.headers, TRUST_PROXY);
  if (await handleConsoleRoutes({ path, method, url, req, res, me, secure })) return true;

  /* --- everything below acts on one NAS --- */
  const nas = nasFor(url);

  if (path === "/api/stream") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const send = (r: Realtime) => res.write(`data: ${JSON.stringify(r)}\n\n`);
    /*
     * Subscribed to whichever client is current for this server, and moved
     * when that changes. Editing a connection closes its client and makes a
     * new one; the stream used to stay on the closed one, receiving nothing
     * but its own pings, and the page showed frozen figures until reloaded.
     */
    const connId = store.get(url.searchParams.get("c"))?.id;
    let off: () => void = () => undefined;
    const subscribe = (client: TrueNas): void => {
      off();
      if (client.realtime) send(client.realtime);
      off = client.onRealtime(send);
    };
    subscribe(nas);
    const offReplaced = store.onClientReplaced((id) => {
      if (id !== connId) return;
      const conn = store.get(id);
      // Removed altogether: nothing more will come, so let the browser know
      // by ending the stream rather than leaving it open and silent.
      if (!conn || conn.id !== id) {
        res.end();
        return;
      }
      try {
        subscribe(store.clientFor(conn));
      } catch {
        res.end();
      }
    });
    const beat = setInterval(() => res.write(": ping\n\n"), 20_000);
    req.on("close", () => {
      off();
      offReplaced();
      clearInterval(beat);
    });
    return true;
  }

  /* --- jobs --- */
  const jobMatch = /^\/api\/jobs\/(\d+)$/.exec(path);
  if (jobMatch) {
    const status = await nas.jobStatus(Number(jobMatch[1]));
    /*
     * What a job returned is for administrators. Progress and outcome are
     * harmless; the result is whatever the method produced, and for some that
     * is a secret — exporting a dataset's encryption key is a job whose result
     * is the key. Job ids are sequential, so a viewer could simply count.
     */
    json(res, 200, me.role === "admin" ? status : { ...status, result: null });
    return true;
  }

  /*
   * One NAS, one module after another until one answers. Order matters only
   * where prefixes overlap: /api/files and /api/shares are whole subtrees and
   * claim theirs first.
   */
  const ctx = { path, method, url, req, res, nas, me, secure };
  if (path.startsWith("/api/shares") && (await handleShareRoutes(ctx))) return true;
  if (path.startsWith("/api/files") && (await handleFileRoutes(ctx))) return true;
  for (const handle of [
    handleAppRoutes,
    handleNasUserRoutes,
    handleStorageRoutes,
    handleDiskRoutes,
    handleSnapshotRoutes,
    handleNetworkRoutes,
    handleSafetyRoutes,
    handleSystemRoutes,
  ]) {
    if (await handle(ctx)) return true;
  }

  json(res, 404, { error: "No such endpoint." });
  return true;
}

/* ------------------------------------------------------------------- static */

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
};

async function serveStatic(url: URL, res: ServerResponse): Promise<void> {
  const rel = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
  const candidate = join(WEB_ROOT, rel);
  const file = rel === "/" || !extname(rel) ? join(WEB_ROOT, "index.html") : candidate;
  try {
    const buf = await readFile(file);
    res.writeHead(200, {
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      "cache-control": file.includes("/assets/") ? "public, max-age=31536000, immutable" : "no-store",
    });
    res.end(buf);
  } catch {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Not found");
  }
}

/* -------------------------------------------------------------------- serve */

/**
 * The URL a request is for, or null when it is not one.
 *
 * `new URL("//", "http://host")` throws. So does any request whose Host header
 * has a space in it. This ran outside the handler's try, in an async function,
 * so the throw became an unhandled rejection and ended the process: one
 * request, from anyone who could reach the port, signed in or not.
 */
function requestUrl(req: IncomingMessage): URL | null {
  try {
    // The Host header is not needed to route anything — only the path and the
    // query are read — so a fixed base keeps a malformed one out of it.
    const raw = req.url ?? "/";
    return new URL(raw.startsWith("/") ? raw.replace(/^\/{2,}/, "/") : raw, "http://console.invalid");
  } catch {
    return null;
  }
}

const server = createServer(async (req, res) => {
  const url = requestUrl(req);
  if (!url) {
    res.writeHead(400, { "content-type": "text/plain", connection: "close" });
    res.end("Bad request");
    return;
  }
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);

  /*
   * Audit log, attached before the route runs so the response status at close
   * is the one the user got — a refused viewer write is a 403, a bad confirm
   * is a 400, a destroyed pool is a 200. Reads are not recorded: the point is
   * "who changed what", not "who looked at what", and the log would fill with
   * sidebar polling in a week. The session is read from the request cookie, so
   * /api/login has no account attached — the request had none when it
   * arrived — and carries the name that was tried instead.
   */
  const method = req.method ?? "GET";
  if (url.pathname.startsWith("/api/") && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    const session = readSession(req);
    const who = session ? accounts.byId(session.accountId) : undefined;
    res.on("close", () => {
      audit.log({
        ts: Date.now(),
        accountId: who?.id ?? null,
        username: who?.username ?? (res as { auditName?: string }).auditName ?? null,
        method,
        path: url.pathname,
        status: res.statusCode,
      });
    });
  }

  try {
    if (await handleApi(req, res, url)) return;
    await serveStatic(url, res);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[api] ${req.method} ${url.pathname}: ${message}`);
    if (!res.headersSent) {
      /*
       * 400, not 502.
       *
       * Nearly everything that lands here is the NAS declining something —
       * "this drive does not support self-tests", "dataset is busy", "pool not
       * found". That is a bad request, not a broken gateway, and the
       * distinction is not academic: a reverse proxy is entitled to replace a
       * 5xx body with its own error page, and Cloudflare does. Through the
       * tunnel every one of these arrived at the browser as
       * "error code: 502" in HTML, which the client then tried to parse as
       * JSON — so the user saw `Unexpected token '<'` instead of the reason.
       *
       * 502 is kept for the one case it describes: this console could not
       * reach the NAS at all.
       */
      json(res, statusForError(e), { error: message });
    } else {
      res.end();
    }
  }
});

server.on("upgrade", (req, socket, head) => {
  // Its own try: an upgrade handler that throws is the same unhandled
  // exception as a request handler that does, and the same end of the process.
  try {
    if (!requestUrl(req)) {
      socket.destroy();
      return;
    }
    if (handleUpgrade(req, socket, head)) return;
  } catch (e) {
    console.error("[shell] upgrade refused:", e instanceof Error ? e.message : e);
  }
  socket.destroy();
});

// A client that sends something that is not HTTP at all.
server.on("clientError", (_e, socket) => {
  if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  else socket.destroy();
});

/*
 * The last line of defence, not the first. Each handler above catches its
 * own errors; these are for the one nobody thought of. A console that manages
 * a NAS should log an unexpected error and keep answering — the alternative
 * is that any single bug, anywhere, is a way to switch it off.
 */
process.on("unhandledRejection", (reason) => {
  console.error("[eznas] unhandled rejection:", reason instanceof Error ? (reason.stack ?? reason.message) : reason);
});
process.on("uncaughtException", (e) => {
  console.error("[eznas] uncaught exception:", e.stack ?? e.message);
});

server.listen(PORT, () => console.log(`[eznas] ${VERSION} listening on :${PORT}`));

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    server.close();
    watcher.stop();
    store.closeAll();
    process.exit(0);
  });
}
