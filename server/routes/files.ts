import type { IncomingMessage, ServerResponse } from "node:http";
import { posix } from "node:path";
import type { TrueNas } from "../truenas.js";
import * as store from "../store.js";
import * as files from "../files.js";
import * as exec from "../nas-exec.js";
import { uploadTo } from "../upload.js";
import { searchFiles } from "../search.js";
import { bodyOf, confirmed, json, optStr, str, underMnt } from "../http.js";
import { guardRecursive, levelToPerms, type AclEntry, type AclResult } from "../acl.js";
import { hasBinSuffix, hasLegacyStamp, restoreTarget, withoutStamp } from "../restore-target.js";
import { binForFolder, binHolding, deleteTarget, olderBinFolders } from "../recycle-bin.js";
import {
  inScope,
  isOffLimits,
  looksLikeConsoleData,
  requireAllowed,
  requireInScope,
  requireNotConsoleData,
  scopeOf,
  searchRoots,
  tidyPath,
  visibleEntries,
} from "../scopes.js";
import { HttpError } from "../http.js";
import { randomBytes } from "node:crypto";
import type { Account } from "../accounts.js";

/**
 * Everything under /api/files.
 *
 * Lifted out of index.ts, which was a single if-chain 2500 lines long. The
 * recycle-bin helpers came with it: they are used by nothing else, and a
 * helper that outlives its only caller in a shared file is how that file grew
 * in the first place.
 */

export interface FileRouteContext {
  path: string;
  method: string;
  url: URL;
  req: IncomingMessage;
  res: ServerResponse;
  nas: TrueNas;
  /** Who is asking. Decides which folders the answer may include. */
  me: Pick<Account, "role" | "folders">;
}

/** True if this request was one of ours. */
export async function handleFileRoutes(ctx: FileRouteContext): Promise<boolean> {
  const { path, method, url, req, res, nas } = ctx;
  // The folders this account is confined to; empty for an administrator and
  // for a viewer nobody has restricted. Every read below that names a path
  // checks it against this, and writes never get here from a scoped account.
  const scope = scopeOf(ctx.me);
  // The routes that only read answer a read and nothing else: answered
  // whatever the method, a write sent to one of them came back looking done.
  const reading = method === "GET" || method === "HEAD";

  if (path === "/api/files" && reading) {
    // Confined to /mnt: everything a storage console has business showing is
    // under it, and letting the path float free would turn a read-only browser
    // into a way to page through /etc.
    const target = tidyPath(underMnt(url.searchParams.get("path") || "/mnt"));
    const viewer = ctx.me.role !== "admin";
    requireAllowed(ctx.me, target);
    if (scope.length) {
      // Refused before the NAS is asked anything, and — inside a scope — on
      // the folder a symlink really leads to rather than on its name.
      visibleEntries(scope, target, []);
    }
    if (viewer && target !== "/mnt") {
      // Where it really is, for every viewer: a link into the apps' folder or
      // the console's own is refused by where it goes, not by what it is called.
      const real = await realPath(nas, target);
      requireAllowed(ctx.me, real);
      if (scope.length && inScope(scope, target)) requireInScope(scope, real);
    }
    const [entries, space] = await Promise.all([
      nas.call<Array<Record<string, unknown>>>("filesystem.listdir", [target]),
      // Which dataset this folder actually sits on, and how full it is. "/mnt"
      // itself is not a filesystem, so it has none.
      nas
        .call<Record<string, unknown>>("filesystem.statfs", [target])
        .then((s) => ({
          source: s.source as string,
          total: Number(s.total_bytes ?? 0),
          free: Number(s.avail_bytes ?? 0),
        }))
        .catch(() => null),
    ]);
    // The console's own data folder, recognised by what is in it. Its location
    // is not always known; its contents are unmistakable.
    requireNotConsoleData(
      ctx.me,
      entries.map((e) => e.name),
    );
    const shown = viewer ? await withoutConsoleFolders(nas, entries) : entries;
    json(res, 200, {
      path: target,
      parent: target === "/mnt" ? null : target.split("/").slice(0, -1).join("/") || "/mnt",
      space,
      // Moving needs a shell, which needs the account password. Without it the
      // browser should not offer drag-and-drop at all rather than let every
      // drop fail.
      canMove: !!store.sudoPasswordFor(store.get(url.searchParams.get("c"))!),
      entries: visibleEntries(scope, target, shown)
        .map((e) => ({
          name: e.name,
          path: e.path,
          type: e.type,
          size: e.size,
          mode: e.mode,
          uid: e.uid,
          gid: e.gid,
          isMountpoint: e.is_mountpoint,
          /*
           * The bin is a folder, and hiding it made it one you had to know
           * about. It is marked as its own kind rather than dropped, so the
           * browser can put it where a deleted-items folder belongs — in the
           * listing, named, and opening into the view built for it rather
           * than into a tree of timestamped mirror directories.
           */
          kind: e.name === ".recycle" ? "bin" : e.type === "DIRECTORY" ? "dir" : files.kindOf(String(e.name)),
        }))
        .sort((a, b) =>
          a.type === b.type ? String(a.name).localeCompare(String(b.name)) : a.type === "DIRECTORY" ? -1 : 1,
        ),
    });
    return true;
  }

  /**
   * File contents.
   *
   * Split in two because the NAS's download URLs cannot serve a byte range:
   * media is cached locally and served with ranges so seeking works, while
   * images and documents stream straight through.
   */
  if ((path === "/api/files/content" || path === "/api/files/download") && reading) {
    const raw = url.searchParams.get("path");
    if (!raw) throw new Error("Which file?");
    const target = tidyPath(underMnt(raw));
    requireInScope(scope, target);
    requireAllowed(ctx.me, target);

    const conn = store.get(url.searchParams.get("c"));
    if (!conn) throw new Error("No TrueNAS server is configured.");

    const stat = await nas.call<Record<string, unknown>>("filesystem.stat", [target]);
    if (String(stat.type) !== "FILE") throw new Error("That is not a file.");
    // And where it really lands: a symlink inside /mnt pointing at /etc would
    // otherwise pass every check above.
    const real = typeof stat.realpath === "string" ? posix.normalize(stat.realpath) : target;
    if (real !== "/mnt" && !real.startsWith("/mnt/")) {
      throw new Error("That file resolves to somewhere outside /mnt.");
    }
    requireInScope(scope, real);
    requireAllowed(ctx.me, real);
    if (ctx.me.role !== "admin") {
      // And not out of the console's data folder under some other name — its
      // preview cache, a copy of the key somebody made. One listing of the
      // folder the file is really in settles it.
      const siblings = await nas
        .call<Array<Record<string, unknown>>>("filesystem.listdir", [posix.dirname(real)])
        .catch(() => [] as Array<Record<string, unknown>>);
      requireNotConsoleData(
        ctx.me,
        siblings.map((e) => e.name),
      );
    }
    const size = Number(stat.size ?? 0);
    const kind = files.kindOf(target);
    const wantsDownload = path === "/api/files/download";

    if (!wantsDownload && (kind === "video" || kind === "audio")) {
      await files.streamMedia(nas, conn, target, size, req.headers.range, res, String(stat.mtime ?? ""));
      return true;
    }

    if (!wantsDownload && size > files.MAX_INLINE) {
      throw new Error(
        `This file is ${(size / 1024 ** 2).toFixed(0)} MB, too large to open in the browser. Download it instead.`,
      );
    }

    await files.streamThrough(nas, conn, target, res, { download: wantsDownload });
    return true;
  }

  if (path === "/api/files/cache") {
    if (ctx.me.role !== "admin") throw new HttpError("That is an administrator's.", 403);
    if (method === "GET") {
      json(res, 200, files.cacheStats());
      return true;
    }
    if (method === "DELETE") {
      files.clearCache();
      json(res, 200, { ok: true });
      return true;
    }
  }

  /**
   * Who can get at a folder.
   *
   * ZFS on this NAS uses POSIX draft ACLs, which are three fixed entries —
   * owner, owning group, everyone else — plus a named entry per extra user or
   * group, and a MASK that caps what any of the named ones actually get. The
   * mask is the part that surprises people: an entry granting write is
   * silently reduced to read if the mask says read, so it is always recomputed
   * here rather than left to whatever was there before.
   */
  if (path === "/api/files/permissions") {
    if (method === "GET") {
      const target = tidyPath(underMnt(url.searchParams.get("path") || "/mnt"));
      requireInScope(scope, target);
      requireAllowed(ctx.me, target);
      if (ctx.me.role !== "admin") {
        // On where it really is. The owner and ACL returned are the link
        // target's, so the check has to be on the target too.
        const real = await realPath(nas, target);
        requireInScope(scope, real);
        requireAllowed(ctx.me, real);
      }
      const [acl, stat, users, groups] = await Promise.all([
        nas.call<AclResult>("filesystem.getacl", [target]),
        nas.call<Record<string, unknown>>("filesystem.stat", [target]),
        nas.call<Array<Record<string, unknown>>>("user.query", [[["builtin", "=", false]]]),
        nas.call<Array<Record<string, unknown>>>("group.query", [[["builtin", "=", false]]]),
      ]);
      json(res, 200, {
        path: target,
        acltype: acl.acltype,
        trivial: acl.trivial,
        owner: { uid: acl.uid, name: stat.user ?? null },
        group: { gid: acl.gid, name: stat.group ?? null },
        mode: Number(stat.mode ?? 0) & 0o777,
        isDirectory: stat.type === "DIRECTORY",
        entries: (acl.acl ?? []).map((e) => ({
          tag: e.tag,
          id: e.id,
          // The NAS names nobody here: a named entry comes with its number
          // and a null. The names are in the lists fetched alongside.
          who: e.who ?? nameOfEntry(e.tag, e.id, users, groups),
          isDefault: e.default === true,
          perms: { read: !!e.perms?.READ, write: !!e.perms?.WRITE, execute: !!e.perms?.EXECUTE },
        })),
        users: users.map((u) => ({ uid: u.uid, username: u.username, full: u.full_name })),
        groups: groups.map((g) => ({ gid: g.gid, group: g.group })),
      });
      return true;
    }

    if (method === "PUT") {
      const b = await bodyOf(req);
      const target = tidyPath(underMnt(str(b, "path")));
      // Before anything is asked of the NAS: a recursive rewrite has to name
      // the folder back, and the top of a pool needs saying twice.
      guardRecursive(b, target);
      const conn = store.get(url.searchParams.get("c"));
      if (!conn) throw new Error("No TrueNAS server is configured.");

      const acl = await nas.call<AclResult>("filesystem.getacl", [target]);
      if (acl.acltype !== "POSIX1E") {
        throw new Error(`This folder uses ${acl.acltype} permissions, which this console cannot edit yet.`);
      }

      const owner = (b.owner ?? {}) as { uid?: unknown; gid?: unknown };
      const recursive = b.recursive === true;
      const inherit = b.inherit !== false;

      // Owner first, with chown, and waited for.
      //
      // Not setperm: that refuses a payload carrying only uid and gid —
      // "must either explicitly specify permissions or contain the stripacl
      // option" — and both of those escapes are wrong here. A mode would
      // collapse the ACL down to three entries and stripacl would delete it
      // outright, which is the opposite of what this endpoint is for.
      //
      // Waited for, because setacl runs next against the same path. Fired
      // together they raced, and the folder silently kept its old owner.
      const uid = owner.uid === undefined || owner.uid === null ? undefined : Number(owner.uid);
      const gid = owner.gid === undefined || owner.gid === null ? undefined : Number(owner.gid);
      if (uid !== undefined || gid !== undefined) {
        await nas.runJob("filesystem.chown", [
          {
            path: target,
            ...(uid !== undefined ? { uid } : {}),
            ...(gid !== undefined ? { gid } : {}),
            options: { recursive, traverse: false },
          },
        ]);
      }

      const grants = Array.isArray(b.access) ? (b.access as Array<Record<string, unknown>>) : [];
      const named = grants.map((g) => ({
        tag: g.kind === "group" ? "GROUP" : "USER",
        id: Number(g.id),
        perms: levelToPerms(String(g.level ?? "read")),
        default: false,
      }));

      const base = {
        ownerPerms: levelToPerms(String((b.ownerLevel as string) ?? "full")),
        groupPerms: levelToPerms(String((b.groupLevel as string) ?? "read")),
        otherPerms: levelToPerms(String((b.otherLevel as string) ?? "none")),
      };

      // The mask has to be at least as permissive as the most permissive named
      // entry, or that entry does nothing.
      const mask = named.reduce(
        (acc, e) => ({
          READ: acc.READ || e.perms.READ,
          WRITE: acc.WRITE || e.perms.WRITE,
          EXECUTE: acc.EXECUTE || e.perms.EXECUTE,
        }),
        { ...base.groupPerms },
      );

      const dacl: AclEntry[] = [
        { tag: "USER_OBJ", id: -1, perms: base.ownerPerms, default: false },
        { tag: "GROUP_OBJ", id: -1, perms: base.groupPerms, default: false },
        ...named,
        ...(named.length ? [{ tag: "MASK", id: -1, perms: mask, default: false } as AclEntry] : []),
        { tag: "OTHER", id: -1, perms: base.otherPerms, default: false },
      ];

      // Default entries are what a directory hands to things created inside it
      // later. Without them, granting somebody write and then having them find
      // every new file unreadable is the next question.
      if (inherit && b.isDirectory !== false) {
        for (const e of [...dacl]) dacl.push({ ...e, default: true });
      }

      json(res, 200, {
        jobId: await nas.startJob("filesystem.setacl", [
          {
            path: target,
            dacl,
            acltype: "POSIX1E",
            options: { recursive, traverse: false },
          },
        ]),
      });
      return true;
    }
  }

  /**
   * The recycle bin.
   *
   * TrueNAS has no delete in its API at all, so this console could not offer
   * one — and the first thing that would have been built on a shell rm is the
   * one operation with no undo whatsoever. Deleting therefore moves the item
   * into a bin at the root of its own dataset instead.
   *
   * Per dataset rather than one global bin, because a move between datasets is
   * a copy of every byte: binning a 40 GB video has to be instant, and it has
   * to stay on the dataset whose space it is already using. (It was per pool
   * for a while, which is the same mistake one level up: see recycle-bin.ts.)
   */
  /**
   * How a delete or a move that is still running is getting on.
   *
   * Asked for by the browser when the request that started it answered with
   * `pending` rather than a result.
   */
  if (path === "/api/files/ops" && method === "GET") {
    if (ctx.me.role !== "admin") throw new HttpError("That is an administrator's.", 403);
    const op = ops.get(url.searchParams.get("id") ?? "");
    if (!op) throw new HttpError("That is no longer being tracked. Reload the folder to see where things are.", 404);
    json(res, 200, viewOf(op));
    return true;
  }

  if (path === "/api/files/recycle") {
    const conn = store.get(url.searchParams.get("c"));
    if (!conn) throw new Error("No TrueNAS server is configured.");

    if (method === "GET") {
      const asked = tidyPath(underMnt(url.searchParams.get("path") || "/mnt"));
      requireAllowed(ctx.me, asked);
      // The same answer the folder listing gives: outside the account's
      // folders is refused, not answered with an empty bin and its path.
      if (scope.length) visibleEntries(scope, asked, []);
      const mounts = await datasetMounts(nas);
      const bin = binForFolder(asked, mounts);
      if (!bin) {
        json(res, 200, { bin: null, entries: [] });
        return true;
      }
      const contents: Array<Record<string, unknown>> = [];
      // The dataset's own bin, then what an earlier version left for it in
      // the bins above. Each is read relative to the bin it is actually in.
      for (const folder of [bin, ...olderBinFolders(bin, mounts)]) {
        const entries = await nas
          .call<Array<Record<string, unknown>>>("filesystem.listdir", [folder])
          .catch(() => [] as Array<Record<string, unknown>>);
        contents.push(...(await binContents(nas, binHolding(folder)!, folder, entries)));
      }
      const viewer = ctx.me.role !== "admin";
      json(res, 200, {
        bin,
        // A bin is per dataset, so it holds what everybody deleted. A scoped
        // account sees what came out of its own folders, and no viewer sees
        // what came out of somewhere they could not have opened.
        entries: contents.filter(
          (e) => inScope(scope, String(e.original)) && !(viewer && isOffLimits(String(e.original))),
        ),
      });
      return true;
    }

    // Delete: move each item into its dataset's bin, mirroring where it was.
    if (method === "POST") {
      const b = await bodyOf(req);
      const items = Array.isArray(b.paths) ? (b.paths as unknown[]).map(String) : [];
      if (!items.length) throw new Error("Nothing to delete.");
      if (items.length > MAX_BATCH) throw new Error(tooMany("deleted", items.length));

      const mounts = await datasetMounts(nas);
      const steps: Step[] = [];
      const refused: Failure[] = [];
      for (const raw of items) {
        let from = raw;
        try {
          from = exec.safePath(tidyPath(underMnt(raw)));
          const { to } = deleteTarget(from, mounts);
          steps.push({ path: from, command: exec.recycleCommand(from, to), what: `Could not delete ${from}` });
        } catch (e) {
          refused.push({ path: from, error: e instanceof Error ? e.message : String(e) });
        }
      }
      const op = begin(conn, steps, refused);
      await settled(op);
      json(res, 200, { binned: op.done, failed: op.failed, ...pendingOf(op) });
      return true;
    }

    /*
     * Restore: the same move backwards — to where the item came from, or to
     * wherever was asked for instead.
     *
     * The default is still the original location, because that is what "put
     * back" means. The alternatives exist because the original folder may be
     * gone, its name may since have been taken, or the reason for going into
     * the bin in the first place may have been that it was in the wrong place.
     */
    if (method === "PUT") {
      const b = await bodyOf(req);
      const from = exec.safePath(tidyPath(underMnt(str(b, "path"))));
      const bin = binHolding(from);
      if (!bin) throw new Error("That is not in a recycle bin.");
      const target = restoreTarget({
        from,
        bin,
        toDir: optStr(b, "toDir") ?? null,
        name: optStr(b, "name") ?? null,
        legacyStamp: await stampedByBin(nas, from),
      });
      // Re-checked after resolution: the pieces were validated separately,
      // and it is the joined path that actually gets written.
      const to = exec.safePath(underMnt(target.path));
      /*
       * Where it goes if the name has been taken since. Chosen here, so the
       * answer can name the file that was actually written: the script used
       * to pick a timestamp of its own and the route then looked for the
       * requested name, found the file that was already there, and sent the
       * person to it as if it were the one restored.
       */
      const aside = exec.safePath(asideName(to));
      // Out of an older, pool-root bin this is a copy between datasets, so it
      // is given the time a copy takes rather than half a minute.
      const result = await exec.run(conn, exec.restoreCommand(from, to, aside), exec.LONG_TIMEOUT);
      const movedAside = result.code === exec.MOVED_ASIDE;
      if (!movedAside) exec.orThrow(result, `Could not restore ${from}`);
      json(res, 200, { ok: true, path: movedAside ? aside : to, movedAside });
      return true;
    }

    // Empty: the one genuinely destructive operation, named to confirm.
    if (method === "DELETE") {
      const b = await bodyOf(req);
      const mounts = await datasetMounts(nas);
      const bin = binForFolder(tidyPath(underMnt(str(b, "path"))), mounts);
      if (!bin) throw new Error("There is no bin for that path.");
      confirmed(b, bin);
      // What the listing showed from the bins above goes too: the person was
      // told a number of items, and that number included these. One session
      // for all of them; a folder that is not there is not an error.
      const folders = [bin, ...olderBinFolders(bin, mounts)].map((f) => exec.safePath(f));
      const results = await exec.runBatch(conn, folders.map(exec.emptyBinCommand));
      results.forEach((r, i) => exec.orThrow(r, `Could not empty ${folders[i]}`));
      json(res, 200, { ok: true });
      return true;
    }
  }

  /**
   * Searching for a file by name.
   *
   * Server-Sent Events rather than one JSON reply, so a hit shows the moment
   * it is found and Stop actually stops. The console already speaks SSE for
   * the live figures on Home, so this is a pattern the front end has.
   */
  if (path === "/api/files/search" && reading) {
    const asked = tidyPath(underMnt(url.searchParams.get("root") ?? "/mnt"));
    const query = (url.searchParams.get("q") ?? "").trim();
    // Counted in characters, not in the units a string is stored in, and one
    // is enough when it is not a plain letter: a single 中 or £ is a whole word
    // or a whole sign, where a single "a" matches nearly every file there is.
    const letters = [...query];
    if (letters.length < 2 && !(letters.length === 1 && query.codePointAt(0)! > 0x7f)) {
      json(res, 400, { error: "Search for at least two characters." });
      return true;
    }
    // Before the stream opens, so a refusal is a status and a sentence rather
    // than an event on a stream that then quietly falls back to walking.
    exec.safeArg(query, "That search");
    exec.safePath(asked);
    requireAllowed(ctx.me, asked);
    const viewer = ctx.me.role !== "admin";
    /*
     * A viewer searches from where the folder really is.
     *
     * The scope check used to be on the name alone, and `find` given a link
     * follows it: a link inside a viewer's folder, pointing anywhere, listed
     * what it pointed at. Resolving first means the folder that is checked is
     * the folder that is searched.
     */
    const roots: string[] = [];
    for (const from of searchRoots(scope, asked)) {
      if (!viewer || from === "/mnt") {
        roots.push(from);
        continue;
      }
      const real = await realPath(nas, from);
      requireInScope(scope, real);
      requireAllowed(ctx.me, real);
      if (real !== "/mnt" && !real.startsWith("/mnt/")) throw new HttpError("That folder is outside /mnt.", 403);
      roots.push(exec.safePath(real));
    }
    const conn = store.get(url.searchParams.get("c"));
    if (!conn) throw new Error("No TrueNAS server is configured.");

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
      // Without this a reverse proxy buffers the whole stream and delivers
      // every result at the end, which is the one thing this must not do.
      "x-accel-buffering": "no",
    });

    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    // A browser that navigated away is not owed the rest of the search — and
    // the `find` it started should not go on reading the pool for nobody.
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    const stopped = () => gone.signal.aborted;

    const limits = { maxResults: 500, maxMs: 60_000 };
    const deadline = Date.now() + limits.maxMs;
    let count = 0;
    let cut: "time" | "count" | null = null;
    try {
      // One search per folder the account may look in. For an unscoped
      // account that is the root it asked for and nothing changes.
      outer: for (const from of roots) {
        const left = deadline - Date.now();
        if (left <= 0) {
          cut = "time";
          break;
        }
        const report: { cut?: "time" | "count" } = {};
        const budget = { maxResults: limits.maxResults - count, maxMs: left };
        for await (const hit of searchFiles(nas, conn, from, query, budget, report, gone.signal)) {
          if (stopped()) break outer;
          // The bin holds what everybody deleted, whatever the search root.
          if (!inScope(scope, hit.path) || (scope.length && hit.path.includes("/.recycle/"))) continue;
          if (viewer && isOffLimits(hit.path)) continue;
          send("hit", hit);
          count += 1;
          if (count >= limits.maxResults) {
            cut = "count";
            break outer;
          }
        }
        if (report.cut) {
          cut = report.cut;
          break;
        }
      }
      // `cut` says why it stopped short, so the page can say "stopped after a
      // minute" instead of showing a partial list as if it were all there is.
      if (!stopped()) send("done", { count, truncated: cut !== null, cut });
    } catch (e) {
      if (!stopped()) send("failed", { error: e instanceof Error ? e.message : String(e) });
    }
    res.end();
    return true;
  }

  /**
   * Receiving a file.
   *
   * The body is the file itself, streamed straight through to the NAS — the
   * multipart envelope is added on the far side, so nothing is buffered here
   * and a file larger than this console's memory is not a special case.
   *
   * The folder and the name travel in the query rather than in a form,
   * because reading a multipart form to find out where to send a multipart
   * form means holding the whole upload first.
   */
  if (path === "/api/files/upload" && method === "POST") {
    const dir = tidyPath(underMnt(url.searchParams.get("path") ?? ""));
    const name = url.searchParams.get("name") ?? "";
    const size = Number(req.headers["content-length"] ?? 0);
    if (!Number.isFinite(size) || size <= 0) {
      json(res, 400, { error: "The upload did not say how large it is." });
      return true;
    }
    // Normalising collapses any ".." the name carries; underMnt then decides
    // whether the result is allowed. Both are needed — the first makes the
    // path canonical, the second is the check.
    const target = underMnt(posix.normalize(`${dir}/${name}`));
    // And the folder must still be the one that was asked for: a name of
    // "../elsewhere/x" normalises to a valid path under /mnt, which underMnt
    // would accept while writing somewhere nobody chose.
    if (posix.dirname(target) !== dir) {
      json(res, 400, { error: "That file name cannot be used." });
      return true;
    }
    const conn = store.get(url.searchParams.get("c"));
    if (!conn) throw new Error("No TrueNAS server is configured.");

    // The folder and whatever already has the name, asked about together:
    // two questions that do not depend on each other, and a round trip saved
    // on every file.
    const [folder, existing] = await Promise.all([
      nas.call<Record<string, unknown>>("filesystem.stat", [dir]).catch(() => null),
      nas.call<Record<string, unknown>>("filesystem.stat", [target]).catch(() => null),
    ]);
    if (!folder || String(folder.type) !== "DIRECTORY") {
      json(res, 400, { error: "That folder is not there any more." });
      return true;
    }
    /*
     * Asked here, not only in the browser. The browser's check is against the
     * listing it loaded when the page opened; a file that arrived since — from
     * a share, from another tab — was replaced without a word. Replacing is
     * still possible, and has to be said.
     */
    const overwrite = url.searchParams.get("overwrite") === "1";
    if (existing && String(existing.type) !== "FILE") {
      json(res, 409, { error: `There is already a folder called ${name} here.`, exists: true });
      return true;
    }
    if (existing && !overwrite) {
      json(res, 409, { error: `${name} is already here. Choose whether to replace it or keep both.`, exists: true });
      return true;
    }

    /*
     * Where the bytes go while they arrive.
     *
     * Onto the final name when nothing is there: a transfer that dies leaves
     * a partial file, which is removed below when it can be. Onto a name of
     * their own when something is: the file being replaced stays whole until
     * its replacement has arrived whole, and is swapped in by a rename.
     */
    const canShell = !!store.sudoPasswordFor(conn);
    if (existing && !canShell) {
      json(res, 400, {
        error:
          `Replacing ${name} safely needs the NAS account's password, which is not saved for this server. ` +
          "Add it under Settings → Servers, or keep both.",
      });
      return true;
    }
    const landing = existing ? exec.safePath(`${dir}/.${name}.uploading-${randomBytes(4).toString("hex")}`) : target;
    try {
      await uploadTo(nas, conn, landing, req, size);
      if (landing !== target) {
        exec.orThrow(
          await exec.run(conn, exec.replaceCommand(landing, exec.safePath(target))),
          `Could not replace ${name}`,
        );
      }
    } catch (e) {
      // What did not arrive whole does not stay. Without a shell there is no
      // way to remove it — the API has no delete — so the message says so.
      let left = !existing;
      if (canShell) {
        left = await exec
          .run(conn, exec.removeFileCommand(exec.safePath(landing)))
          .then((r) => r.code !== 0)
          .catch(() => true);
      }
      const why = e instanceof Error ? e.message : String(e);
      throw new HttpError(
        left ? `${why} — a partial ${posix.basename(landing)} may have been left in ${dir}.` : why,
        e instanceof HttpError ? e.status : 400,
      );
    }
    /*
     * Handed to whoever owns the folder. The NAS writes an upload as root, so
     * a file put into somebody's share from here was one they could see and
     * not change. Best effort: a file that arrived and kept the wrong owner
     * has still arrived.
     *
     * Not when the folder is root's own: the file already is too, and the
     * chown was a job started and waited for that changed nothing — most of
     * the seconds a twelve-byte upload took.
     */
    const uid = Number(folder.uid);
    const gid = Number(folder.gid);
    if (Number.isInteger(uid) && Number.isInteger(gid) && (uid !== 0 || gid !== 0)) {
      await nas
        .runJob("filesystem.chown", [{ path: target, uid, gid, options: { recursive: false, traverse: false } }])
        .catch(() => undefined);
    }
    json(res, 200, { path: target, replaced: !!existing });
    return true;
  }

  if (path === "/api/files/mkdir" && method === "POST") {
    const b = await bodyOf(req);
    // Parent and name kept apart so a name can never widen the target: sending
    // "../../etc/x" as the name would otherwise climb out of the folder the
    // person is looking at, and underMnt alone would still allow it as long as
    // the result landed somewhere under /mnt.
    const parent = underMnt(str(b, "path"));
    const name = str(b, "name");
    if (name.includes("/") || name === "." || name === "..") {
      throw new Error("A folder name cannot contain a slash.");
    }
    const target = underMnt(`${parent}/${name}`);
    json(res, 200, await nas.call("filesystem.mkdir", [{ path: target }]));
    return true;
  }

  /**
   * Moving and renaming.
   *
   * Both are the same shell mv; they are separate routes because the mistakes
   * they can make are different. Rename takes a bare name and builds the
   * destination itself, so a name can never redirect the operation elsewhere.
   * Move takes a destination folder and appends each source's own basename.
   *
   * -n means an existing file at the destination is never overwritten: mv would
   * otherwise silently replace it, and there is no undo here.
   */
  if (path === "/api/files/rename" && method === "POST") {
    const b = await bodyOf(req);
    const from = exec.safePath(underMnt(str(b, "path")));
    const name = str(b, "name");
    if (name.includes("/") || name === "." || name === "..") throw new Error("A name cannot contain a slash.");
    if (from === "/mnt") throw new Error("/mnt itself cannot be renamed.");
    const to = exec.safePath(underMnt(`${from.split("/").slice(0, -1).join("/")}/${name}`));
    const conn = store.get(url.searchParams.get("c"));
    if (!conn) throw new Error("No TrueNAS server is configured.");
    const result = await exec.run(conn, exec.moveCommand(from, to));
    exec.orThrow(result, `Could not rename ${from}`);
    json(res, 200, { ok: true, path: to });
    return true;
  }

  if (path === "/api/files/move" && method === "POST") {
    const b = await bodyOf(req);
    const to = exec.safePath(tidyPath(underMnt(str(b, "to"))));
    const sources = Array.isArray(b.from) ? (b.from as unknown[]).map(String) : [];
    if (!sources.length) throw new Error("Nothing to move.");
    if (sources.length > MAX_BATCH) throw new Error(tooMany("moved", sources.length));

    const conn = store.get(url.searchParams.get("c"));
    if (!conn) throw new Error("No TrueNAS server is configured.");

    const steps: Step[] = [];
    const refused: Failure[] = [];
    for (const raw of sources) {
      let from = raw;
      try {
        from = exec.safePath(tidyPath(underMnt(raw)));
      } catch (e) {
        refused.push({ path: raw, error: e instanceof Error ? e.message : String(e) });
        continue;
      }
      const base = from.split("/").pop() ?? "";
      // A folder cannot be moved into itself or into its own child: mv would
      // either refuse or, for the second case, quietly build a loop.
      if (to === from || to.startsWith(`${from}/`)) {
        refused.push({ path: from, error: "A folder cannot be moved inside itself." });
        continue;
      }
      if (to === from.split("/").slice(0, -1).join("/")) {
        refused.push({ path: from, error: "It is already there." });
        continue;
      }
      steps.push({
        path: from,
        command: exec.moveCommand(from, `${to}/${base}`),
        what: `Could not move ${base}`,
        // Between datasets a move is a copy, and a copy that is cut short
        // leaves what it had written so far.
        partial: `${to}/${base}`,
      });
    }
    const op = begin(conn, steps, refused);
    await settled(op);
    json(res, 200, { moved: op.done, failed: op.failed, ...pendingOf(op) });
    return true;
  }

  return false;
}

/** The user or group a named ACL entry is for, when it is one this console lists. */
function nameOfEntry(
  tag: string,
  id: number,
  users: Array<Record<string, unknown>>,
  groups: Array<Record<string, unknown>>,
): string | null {
  if (tag === "USER") return (users.find((u) => u.uid === id)?.username as string | undefined) ?? null;
  if (tag === "GROUP") return (groups.find((g) => g.gid === id)?.group as string | undefined) ?? null;
  return null;
}

/** Where a path really is, once any symlink in it has been followed. */
async function realPath(nas: TrueNas, path: string): Promise<string> {
  const stat = await nas.call<Record<string, unknown>>("filesystem.stat", [path]);
  return typeof stat.realpath === "string" ? posix.normalize(stat.realpath) : path;
}

/**
 * Where every dataset is mounted, which is what decides whose bin a path
 * belongs to. Asked per request rather than remembered: datasets are created
 * and destroyed from this same console, and a stale list would send a delete
 * across filesystems — the thing the list exists to prevent.
 *
 * An empty list if the NAS will not say. The bin then falls back to the pool
 * root, which is slower for a child dataset but never wrong.
 */
async function datasetMounts(nas: TrueNas): Promise<string[]> {
  const rows = await nas
    .call<Array<Record<string, unknown>>>("pool.dataset.query", [
      [["type", "=", "FILESYSTEM"]],
      { extra: { flat: true, retrieve_children: true, properties: ["mountpoint"] } },
    ])
    .catch(() => [] as Array<Record<string, unknown>>);
  return rows.map((d) => d.mountpoint).filter((m): m is string => typeof m === "string");
}

/* ------------------------------------------------- deletes and moves, tracked */

/** The most items one delete or one move may name. */
const MAX_BATCH = 1000;
const tooMany = (verb: string, n: number): string =>
  `${n} items is more than can be ${verb} in one go (the limit is ${MAX_BATCH}). Select fewer, or ${verb === "deleted" ? "delete" : "move"} the folder they are in.`;

/** How long a request waits before answering "still going" and leaving the browser to ask. */
const ANSWER_WITHIN = 12_000;

interface Failure {
  path: string;
  error: string;
}

interface Step {
  path: string;
  command: string;
  /** The sentence for a failure that explained nothing itself. */
  what: string;
  /** Where a half-finished copy would be, if this is cut short. */
  partial?: string;
}

/**
 * One delete or move of several items.
 *
 * Each item used to be a shell session of its own, all inside the one HTTP
 * request that asked for them: two hundred files took five minutes with
 * nothing on screen, and behind a proxy the browser was told it had failed
 * while the server went on deleting. And a move between datasets — a copy of
 * every byte — was cut off after thirty seconds, half done.
 *
 * So the work is one session, it runs for as long as it needs, and it is not
 * tied to the request. A request that is still waiting after a few seconds
 * answers with what is finished so far and an id to ask about the rest.
 */
interface Op {
  id: string;
  total: number;
  done: string[];
  failed: Failure[];
  finished: boolean;
  promise: Promise<void>;
}

const ops = new Map<string, Op>();

const viewOf = (op: Op) => ({
  id: op.id,
  total: op.total,
  done: op.done,
  failed: op.failed,
  finished: op.finished,
});

/** What to add to an answer when the work is not over yet. */
const pendingOf = (op: Op) => (op.finished ? {} : { pending: op.id, total: op.total });

const settled = (op: Op): Promise<void> =>
  Promise.race([
    op.promise,
    new Promise<void>((resolve) => {
      setTimeout(resolve, ANSWER_WITHIN).unref();
    }),
  ]);

/** Sessions are split so no one script outgrows what a shell argument can hold. */
function sessionsOf(steps: Step[]): Step[][] {
  const out: Step[][] = [];
  let size = 0;
  for (const step of steps) {
    const cost = Buffer.byteLength(step.command) + 80;
    if (!out.length || size + cost > exec.MAX_SCRIPT * 0.8) {
      out.push([]);
      size = 0;
    }
    out[out.length - 1]!.push(step);
    size += cost;
  }
  return out;
}

function begin(conn: store.Connection, steps: Step[], refused: Failure[]): Op {
  const op: Op = {
    id: randomBytes(8).toString("hex"),
    total: steps.length + refused.length,
    done: [],
    failed: [...refused],
    finished: false,
    promise: Promise.resolve(),
  };
  op.promise = (async () => {
    for (const session of sessionsOf(steps)) {
      const seen = new Set<number>();
      const record = (i: number, result: exec.CommandResult) => {
        if (seen.has(i)) return;
        seen.add(i);
        const step = session[i]!;
        const error = exec.errorOf(result, step.what);
        if (error === null) op.done.push(step.path);
        else op.failed.push({ path: step.path, error });
      };
      try {
        const results = await exec.runBatch(
          conn,
          session.map((s) => s.command),
          {
            onItem: (mark) => record(mark.index, mark),
          },
        );
        results.forEach((r, i) => record(i, r));
      } catch (e) {
        // The session ended with items unaccounted for. The first of them may
        // have been part-way through; say where to look rather than guess.
        const why = e instanceof Error ? e.message : String(e);
        let first = true;
        session.forEach((step, i) => {
          if (seen.has(i)) return;
          const hint =
            first && step.partial ? ` If it was being copied, a partial copy may be at ${step.partial}.` : "";
          first = false;
          op.failed.push({ path: step.path, error: `${why}${hint}` });
        });
      }
    }
  })().finally(() => {
    op.finished = true;
    // Kept long enough for a browser that was polling to hear the end.
    setTimeout(() => ops.delete(op.id), 15 * 60_000).unref();
  });
  ops.set(op.id, op);
  return op;
}

/* ---------------------------------------------------------------- the bin */

/** "report.pdf" -> "report (restored 20261224-101500).pdf", for a name that was taken. */
function asideName(path: string): string {
  const cut = path.lastIndexOf("/");
  const name = path.slice(cut + 1);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  const at = exec.binnedSuffix().replace(".binned-", "");
  return `${path.slice(0, cut + 1)}${stem} (restored ${at})${ext}`;
}

/**
 * Whether a bare timestamp on a binned item's name was put there by the bin.
 *
 * Earlier versions de-collided with a suffix indistinguishable from a real
 * name. The bin only ever added one when the plain name was already taken in
 * the bin, so that is the test: the same name without it, beside it.
 */
async function stampedByBin(nas: TrueNas, item: string): Promise<boolean> {
  if (hasBinSuffix(item) || !hasLegacyStamp(item)) return false;
  return await nas
    .call("filesystem.stat", [withoutStamp(item, true)])
    .then(() => true)
    .catch(() => false);
}

/**
 * A listing without the console's own folder in it.
 *
 * Only a folder called "eznas" is looked into — that is the name the
 * installer uses, and looking into every folder would make every listing as
 * slow as the folder is wide. One under another name is still refused when it
 * is opened; this only keeps the usual one from being offered.
 */
async function withoutConsoleFolders(
  nas: TrueNas,
  entries: Array<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for (const e of entries) {
    if (isOffLimits(String(e.path ?? ""))) continue;
    if (e.type === "DIRECTORY" && String(e.name).toLowerCase() === "eznas") {
      const inside = await nas
        .call<Array<Record<string, unknown>>>("filesystem.listdir", [String(e.path)])
        .catch(() => [] as Array<Record<string, unknown>>);
      if (looksLikeConsoleData(inside.map((i) => i.name)) || inside.some((i) => i.name === "data")) continue;
    }
    out.push(e);
  }
  return out;
}

/**
 * Everything in a bin, flattened.
 *
 * The bin mirrors the original folder structure, so a plain listing of its top
 * level would show a folder called "photos" rather than the file that was
 * deleted out of it. Walking it gives back the actual items, each still
 * knowing where it came from.
 */
async function binContents(
  nas: TrueNas,
  bin: string,
  dir: string,
  entries: Array<Record<string, unknown>>,
  depth = 0,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  const names = new Set(entries.map((e) => String(e.name)));
  for (const e of entries) {
    const full = String(e.path);
    // A bare timestamp is the bin's only if the plain name sits beside it.
    const legacy = hasLegacyStamp(full) && names.has(withoutStamp(String(e.name), true));
    const original = withoutStamp(`${bin.slice(0, -"/.recycle".length)}${full.slice(bin.length)}`, legacy);
    // A deleted folder is one item, not a tree to walk into: restoring it puts
    // the whole thing back. Only mirror directories are descended, and only so
    // far — a deep tree of them is still just structure.
    const mirrorOnly = e.type === "DIRECTORY" && depth < 6 && (await isMirror(nas, full));
    if (mirrorOnly) {
      const kids = await nas.call<Array<Record<string, unknown>>>("filesystem.listdir", [full]).catch(() => []);
      out.push(...(await binContents(nas, bin, full, kids, depth + 1)));
      continue;
    }
    out.push({
      name: e.name,
      path: full,
      type: e.type,
      size: e.size,
      original,
      from: original.split("/").slice(0, -1).join("/"),
    });
  }
  return out;
}

/**
 * A directory the bin created to mirror the original path, rather than one
 * somebody deleted. The difference: a mirror only ever contains the things
 * that were binned out of it, and a folder that was itself deleted is restored
 * whole. There is no flag for this, so the test is whether the same folder
 * still exists outside the bin — if it does, this copy is structure.
 */
async function isMirror(nas: TrueNas, dir: string): Promise<boolean> {
  const bin = "/.recycle";
  const idx = dir.indexOf(bin);
  if (idx === -1) return false;
  const outside = dir.slice(0, idx) + dir.slice(idx + bin.length);
  return await nas
    .call("filesystem.stat", [outside])
    .then(() => true)
    .catch(() => false);
}
