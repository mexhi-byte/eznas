import type { IncomingMessage, ServerResponse } from "node:http";
import type { TrueNas } from "../truenas.js";
import { bodyOf, confirmed, json, optStr, str, underMnt } from "../http.js";
import { guardRecursive, levelToPerms, type AclEntry, type AclResult } from "../acl.js";
import { nfsPayload } from "../nfs.js";
import * as store from "../store.js";

/**
 * Everything under /api/shares that creates or changes one.
 *
 * Lifted out of index.ts for the same reason the file routes were: the
 * if-chain there had grown past the point where anyone could see the shape of
 * it. The list is here too, since this module is asked before the switch: a
 * share made or changed answers with the same row the list shows.
 */

/**
 * The pool a shared folder is on, when that pool is not connected, else null.
 *
 * Disconnecting a pool without removing what points at it leaves its shares
 * configured and switched off by the NAS. Listed like any other, such a share
 * is one that somebody turned off for no reason anyone can see.
 */
function missingPoolOf(path: unknown, pools: Set<string> | null): string | null {
  const pool = /^\/mnt\/([^/]+)/.exec(String(path ?? ""))?.[1];
  return pools && pool && !pools.has(pool) ? pool : null;
}

const smbRow = (s: Record<string, unknown>, pools: Set<string> | null = null) => ({
  id: s.id,
  name: s.name,
  path: s.path,
  enabled: s.enabled,
  comment: s.comment,
  purpose: s.purpose,
  timeMachine: s.purpose === "TIMEMACHINE_SHARE" || s.timemachine === true,
  readOnly: s.ro === true,
  missingPool: missingPoolOf(s.path, pools),
});

// id, because without it an export can be listed but not removed — and
// sharing.nfs.delete takes an id, not a path.
const nfsRow = (s: Record<string, unknown>, pools: Set<string> | null = null) => ({
  id: s.id,
  path: s.path,
  enabled: s.enabled,
  comment: s.comment,
  networks: s.networks,
  hosts: s.hosts,
  missingPool: missingPoolOf(s.path, pools),
});

/**
 * What a share was before it was made read-only here, by server and share.
 *
 * Read-only needs the share off its preset, and nothing on the NAS records
 * which preset that was. Kept in memory only: after a restart of the console a
 * share turned writable again simply stays without a preset, as it did before.
 */
const purposeBefore = new Map<string, string>();

export interface ShareRouteContext {
  path: string;
  method: string;
  url: URL;
  req: IncomingMessage;
  res: ServerResponse;
  nas: TrueNas;
}

/** True if this request was one of ours. */
export async function handleShareRoutes(ctx: ShareRouteContext): Promise<boolean> {
  const { path, method, url, req, res, nas } = ctx;

  /* --- shares --- */

  if (path === "/api/shares" && method === "GET") {
    const [smb, nfs, sys, pools] = await Promise.all([
      nas.call<Array<Record<string, unknown>>>("sharing.smb.query"),
      nas.call<Array<Record<string, unknown>>>("sharing.nfs.query"),
      nas.call<{ hostname?: string }>("system.info").catch(() => ({ hostname: "" })),
      // Unknown is not the same as gone: if the pools cannot be listed, no
      // share is said to be missing one.
      nas.call<Array<{ name: string }>>("pool.query").catch(() => null),
    ]);
    // Where the NAS is, for the "connect to it like this" hints. The page's
    // own hostname is the console's, which is a different machine as often
    // as not.
    let address = "";
    try {
      address = new URL(store.get(url.searchParams.get("c"))?.url ?? "").hostname;
    } catch {
      /* no usable address; the hostname alone will have to do */
    }
    const names = Array.isArray(pools) ? new Set(pools.map((p) => p.name)) : null;
    json(res, 200, {
      nas: { hostname: String(sys?.hostname ?? ""), address },
      smb: smb.map((s) => smbRow(s, names)),
      nfs: nfs.map((s) => nfsRow(s, names)),
    });
    return true;
  }

  /**
   * One share, with the permissions that make it work.
   *
   * Creating an SMB share and setting who can reach it are two unrelated calls
   * on the NAS, and doing only the first is the classic homelab dead end: the
   * folder appears on the network and then refuses everybody, because the
   * share is not what grants access — the filesystem ACL is. This does both,
   * in the order that leaves nothing half-done.
   */
  const shareMatch = /^\/api\/shares\/smb\/(\d+)$/.exec(path);
  if (shareMatch) {
    const id = Number(shareMatch[1]);
    const remembered = `${url.searchParams.get("c") ?? ""}:${id}`;
    if (method === "PUT") {
      const b = await bodyOf(req);
      const patch: Record<string, unknown> = {};
      if (optStr(b, "name")) patch.name = optStr(b, "name");
      // An empty string is an answer too: it clears the comment.
      if (typeof b.comment === "string") patch.comment = b.comment.trim();
      if (b.enabled !== undefined) patch.enabled = b.enabled === true;
      let existing: { purpose?: string; ro?: boolean } | undefined;
      if (b.readOnly !== undefined) {
        [existing] = await nas.call<Array<{ purpose?: string; ro?: boolean }>>("sharing.smb.query", [
          [["id", "=", id]],
        ]);
        if (!existing) throw new Error("There is no such share.");
        const wanted = b.readOnly === true;
        if (wanted !== (existing.ro === true)) {
          const purpose = String(existing.purpose ?? "NO_PRESET");
          // A preset overwrites individual flags, so read-only only survives
          // on a share with none. Dropping DEFAULT_SHARE loses nothing; quietly
          // dropping Time Machine (or any other preset) turned a backup target
          // into a plain share, so those are refused instead.
          if (wanted && purpose !== "NO_PRESET" && purpose !== "DEFAULT_SHARE") {
            throw new Error(
              purpose === "TIMEMACHINE_SHARE"
                ? "This is a Time Machine share, and Macs must be able to write their backups to it. It cannot be made read-only."
                : `This share uses the ${purpose} preset, which does not allow read-only. Change it in TrueNAS if that is really what you want.`,
            );
          }
          patch.ro = wanted;
          if (wanted) patch.purpose = "NO_PRESET";
          // Writable again: back onto the preset it was taken off for this,
          // so switching read-only on and off leaves the share as it was.
          else if (purpose === "NO_PRESET" && purposeBefore.has(remembered)) {
            patch.purpose = purposeBefore.get(remembered);
          }
        }
      }
      const saved = await nas.call<Record<string, unknown> | null>("sharing.smb.update", [id, patch]);
      // Noted only once the NAS has taken the change.
      if (patch.ro === true && existing?.purpose === "DEFAULT_SHARE") purposeBefore.set(remembered, "DEFAULT_SHARE");
      if (patch.ro === false) purposeBefore.delete(remembered);
      json(res, 200, smbRow(saved ?? {}));
      return true;
    }
    if (method === "DELETE") {
      const b = await bodyOf(req);
      const [existing] = await nas.call<Array<{ name: string }>>("sharing.smb.query", [[["id", "=", id]]]);
      if (!existing) throw new Error("There is no such share.");
      confirmed(b, existing.name);
      await nas.call("sharing.smb.delete", [id]);
      purposeBefore.delete(remembered);
      json(res, 200, { ok: true });
      return true;
    }
  }

  if (path === "/api/shares/smb" && method === "POST") {
    const b = await bodyOf(req);
    const target = underMnt(str(b, "path"));
    // The purpose presets overwrite individual flags — asking for DEFAULT_SHARE
    // and read-only produced a writable share, silently. NO_PRESET is the only
    // way the ro flag survives the create.
    const readOnly = b.readOnly === true;
    const name = str(b, "name");
    const timeMachine = b.timeMachine === true;

    /*
     * Everything that can be refused is checked before anything is made.
     *
     * The share used to be created first and the rest validated afterwards, so
     * a bad grant or a folder with the other kind of ACL left a share behind,
     * and trying again failed with "name exists".
     */
    if (timeMachine && readOnly) {
      throw new Error("A Time Machine share has to be writable, or Macs cannot back up to it.");
    }
    const [taken] = await nas.call<Array<{ name: string }>>("sharing.smb.query", [[["name", "=", name]]]);
    if (taken && String(taken.name).toLowerCase() === name.toLowerCase()) {
      throw new Error(`There is already a share called ${name}.`);
    }
    const grants = Array.isArray(b.access) ? (b.access as Array<Record<string, unknown>>) : [];
    const named = grants.map((g) => {
      const who = Number(g.id);
      const level = String(g.level ?? "read");
      if (!Number.isInteger(who) || who < 0) throw new Error("Each person or group given access needs a valid id.");
      if (!["read", "write", "full"].includes(level)) throw new Error(`"${level}" is not a level of access.`);
      return { tag: g.kind === "group" ? "GROUP" : "USER", id: who, perms: levelToPerms(level), default: false };
    });
    if (named.length) {
      guardRecursive(b, target);
      const acl = await nas.call<AclResult>("filesystem.getacl", [target]);
      if (acl.acltype !== "POSIX1E") {
        throw new Error(
          `${target} uses ${acl.acltype} permissions, which this console cannot set. Share it without choosing who has access, then set the permissions in TrueNAS.`,
        );
      }
    }

    const share = await nas.call<Record<string, unknown>>("sharing.smb.create", [
      {
        name,
        path: target,
        // Time Machine is a preset the NAS knows: it turns on the Apple
        // extensions and advertises the share to Macs as a backup target.
        purpose: timeMachine
          ? "TIMEMACHINE_SHARE"
          : (optStr(b, "purpose") ?? (readOnly ? "NO_PRESET" : "DEFAULT_SHARE")),
        comment: optStr(b, "comment") ?? "",
        ro: readOnly,
        browsable: true,
        enabled: true,
      },
    ]);

    let started = false;
    let permissions: number | null = null;
    try {
      if (readOnly && share.ro !== true) {
        throw new Error("The NAS would not make the share read-only.");
      }
      // A share nobody can reach is not a share. SMB is off by default on a
      // fresh install, and the failure it produces — the folder simply not
      // appearing on the network — gives no clue why.
      const [cifs] = await nas.call<Array<{ state: string }>>("service.query", [[["service", "=", "cifs"]]]);
      if (cifs?.state !== "RUNNING" && b.startService !== false) {
        await nas
          .call("service.update", [{ service: "cifs" }, { enable: true }])
          .catch(() => nas.call("service.update", ["cifs", { enable: true }]));
        await nas.call("service.start", ["cifs"]);
        started = true;
      }

      /*
       * Now make it actually reachable.
       *
       * A share is only a name pointing at a folder; whether anyone can open it
       * is decided by the folder's ACL. Every dataset here starts owned by root
       * with everybody-else set to read-only, so a freshly shared folder is
       * visible on the network and refuses every write — which reads as "SMB is
       * broken" rather than "nobody has been given access".
       */
      if (named.length) {
        const mask = named.reduce(
          (acc, e) => ({
            READ: acc.READ || e.perms.READ,
            WRITE: acc.WRITE || e.perms.WRITE,
            EXECUTE: acc.EXECUTE || e.perms.EXECUTE,
          }),
          { READ: true, WRITE: false, EXECUTE: true },
        );
        const dacl: AclEntry[] = [
          { tag: "USER_OBJ", id: -1, perms: levelToPerms("full"), default: false },
          { tag: "GROUP_OBJ", id: -1, perms: levelToPerms("read"), default: false },
          ...named,
          { tag: "MASK", id: -1, perms: mask, default: false },
          // Everybody else gets nothing: naming who may use a share and leaving
          // it open to all is worse than not asking at all.
          { tag: "OTHER", id: -1, perms: levelToPerms("none"), default: false },
        ];
        for (const e of [...dacl]) dacl.push({ ...e, default: true });
        permissions = await nas.startJob("filesystem.setacl", [
          {
            path: target,
            dacl,
            acltype: "POSIX1E",
            options: { recursive: b.recursive === true, traverse: false },
          },
        ]);
      }
    } catch (e) {
      // Take the share back out, so what is left is what was there before and
      // trying again is not met with "name exists".
      const reason = e instanceof Error ? e.message : String(e);
      const removed = await nas.call("sharing.smb.delete", [Number(share.id)]).then(
        () => true,
        () => false,
      );
      throw new Error(
        removed
          ? `${reason} The share was not created.`
          : `${reason} The share ${name} was created before that and could not be removed again; delete it under Shared folders before retrying.`,
        { cause: e },
      );
    }

    json(res, 200, {
      share: smbRow(share),
      startedService: started,
      permissionsJobId: permissions,
      // Said outright, so the page can say it: a share with no one named is
      // visible on the network and opens for nobody.
      accessGranted: named.length,
    });
    return true;
  }

  if (path === "/api/shares/nfs" && method === "POST") {
    const b = await bodyOf(req);
    const target = underMnt(str(b, "path"));

    // Built and validated before anything is created, so a bad machine list
    // cannot leave a half-made export behind or start a service for nothing.
    const payload = nfsPayload({
      path: target,
      networks: Array.isArray(b.networks) ? (b.networks as unknown[]).map(String) : [],
      hosts: Array.isArray(b.hosts) ? (b.hosts as unknown[]).map(String) : [],
      readOnly: b.readOnly === true,
      comment: optStr(b, "comment") ?? "",
      maproot: b.maproot === true,
      allowWide: b.allowWide === true,
    });
    const groupId = typeof b.group === "number" ? b.group : null;
    if (!payload.ro && groupId !== null) guardRecursive(b, target);

    const share = await nas.call<Record<string, unknown>>("sharing.nfs.create", [payload]);

    /*
     * An export nobody can reach is not an export.
     *
     * The NFS service is off on a fresh install, and the failure it produces is
     * a mount that hangs and then times out — which reads as a network problem
     * rather than as a service that was never started.
     */
    const [nfs] = await nas.call<Array<{ state: string }>>("service.query", [[["service", "=", "nfs"]]]);
    let started = false;
    if (nfs?.state !== "RUNNING" && b.startService !== false) {
      await nas
        .call("service.update", [{ service: "nfs" }, { enable: true }])
        .catch(() => nas.call("service.update", ["nfs", { enable: true }]));
      await nas.call("service.start", ["nfs"]);
      started = true;
    }

    /*
     * And now make it writable, if it is meant to be.
     *
     * Without maproot, an NFS client writes as whatever uid it claims, and the
     * folder's own POSIX permissions decide the rest. A dataset starts owned by
     * root with group and other read-only, so a read-write export that nobody
     * adjusted is a folder that mounts and then refuses every write.
     */
    let permissions: number | null = null;
    if (!payload.ro && groupId !== null) {
      permissions = await nas.startJob("filesystem.setperm", [
        {
          path: target,
          gid: groupId,
          mode: "775",
          options: { recursive: b.recursive === true, traverse: false },
        },
      ]);
    }

    json(res, 200, { share: nfsRow(share), startedService: started, permissionsJobId: permissions });
    return true;
  }

  /*
   * Removing an export.
   *
   * Named to confirm, like every other destructive action here: the path is
   * what the operator sees in the list, so the path is what they type. The
   * folder and everything in it is untouched — only the export goes.
   */
  const nfsMatch = /^\/api\/shares\/nfs\/(\d+)$/.exec(path);
  if (nfsMatch && method === "DELETE") {
    const id = Number(nfsMatch[1]);
    const b = await bodyOf(req);
    const [existing] = await nas.call<Array<{ path: string }>>("sharing.nfs.query", [[["id", "=", id]]]);
    if (!existing) throw new Error("There is no such export.");
    confirmed(b, existing.path);
    await nas.call("sharing.nfs.delete", [id]);
    json(res, 200, { ok: true });
    return true;
  }

  return false;
}
