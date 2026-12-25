import { bodyOf, confirmed, json, optStr, str } from "../http.js";
import { num, poolIdOf, summarisePool, sval, type PoolRow } from "../nas-shapes.js";
import type { NasRouteContext } from "./context.js";
import { recommendLayouts } from "../layout.js";
import { forecast, history, recordUsage } from "../forecast.js";
import * as store from "../store.js";

/**
 * A name out of the URL path, as the person typed it.
 *
 * The browser percent-encodes a pool called "my pool" as "my%20pool"; compared
 * raw against the NAS's own name it matched nothing, so such a pool could not
 * be scrubbed, disconnected or confirmed.
 */
export function nameFromPath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new Error("That name is not valid.");
  }
}

interface UnusedDisk {
  name: string;
  size: number;
  type?: string;
  model?: string;
  serial?: string;
  exported_zpool?: string | null;
  partitions?: unknown[];
}

/**
 * What a drive that is in no pool still carries, in words, or null for a
 * blank one.
 *
 * "Unused" means "not in an imported pool", not "empty": a drive pulled from
 * another NAS, or one whose pool was disconnected here, is unused and full of
 * somebody's data. Building a pool over it erases that.
 */
export function previousContents(d: UnusedDisk): string | null {
  if (d.exported_zpool) return `Holds the disconnected pool "${d.exported_zpool}".`;
  const parts = Array.isArray(d.partitions) ? d.partitions.length : 0;
  if (parts > 0) return `Has ${parts} partition${parts === 1 ? "" : "s"} from an earlier use.`;
  return null;
}

/**
 * Check a request to build a pool against what the NAS says is there.
 *
 * Pure, so the rule is testable: every drive must be one the NAS lists as
 * unused, the pool's name must be typed back, and a drive that carries
 * something must be named again in `overwrite` — so the person saw that
 * drive's warning rather than "all unused drives".
 */
export function checkPoolCreate(
  body: Record<string, unknown>,
  unused: UnusedDisk[],
): { name: string; disks: string[]; spares: string[] } {
  const name = str(body, "name");
  const disks = Array.isArray(body.disks) ? body.disks.map(String) : [];
  // A hot spare sits idle until a member fails and is then written over, so
  // it is held to everything a data drive is, and cannot be one as well.
  const spares = Array.isArray(body.spares) ? body.spares.map(String) : [];
  if (!disks.length) throw new Error("Select at least one disk.");
  if (new Set(disks).size !== disks.length || new Set(spares).size !== spares.length) {
    throw new Error("A drive is listed twice.");
  }
  const both = spares.find((s) => disks.includes(s));
  if (both) throw new Error(`${both} cannot be both a spare and one of the pool's own drives.`);
  confirmed(body, name);
  const byName = new Map(unused.map((d) => [d.name, d]));
  const overwrite = new Set(Array.isArray(body.overwrite) ? body.overwrite.map(String) : []);
  for (const disk of [...disks, ...spares]) {
    const d = byName.get(disk);
    if (!d) throw new Error(`${disk} is not an unused drive on this NAS. Reload and choose again.`);
    const prior = previousContents(d);
    if (prior && !overwrite.has(disk)) {
      throw new Error(`${disk} is not empty. ${prior} Tick it to confirm it may be erased.`);
    }
  }
  return { name, disks, spares };
}

/**
 * One dataset, as the list shows it. Creating or changing one answers with
 * the same row, not with everything the NAS knows about it.
 */
function datasetRow(d: Record<string, unknown> | null) {
  d ??= {};
  return {
    id: d.id,
    name: d.name,
    pool: d.pool,
    type: d.type,
    encrypted: d.encrypted,
    locked: d.locked === true,
    keyFormat: sval(d.key_format) ?? sval(d.keyformat),
    used: num(d.used),
    available: num(d.available),
    // The NAS leaves `referenced` out of a filtered query; what the dataset
    // itself holds is the figure the page wants either way.
    referenced: num(d.referenced) ?? num(d.usedbydataset),
    quota: num(d.quota),
    compression: sval(d.compressratio),
    mountpoint: d.mountpoint,
  };
}

/** At most one usage sample per pool in this long; the trend is in months. */
const SAMPLE_EVERY_MS = 6 * 3600_000;

/**
 * Whose history a sample belongs to: the server's own id.
 *
 * Not the `c` parameter as sent. A browser on the default server sends none,
 * and the watcher — which samples whether or not anybody is looking — knows
 * the server only by its id, so the two would have kept separate histories of
 * the same pool.
 */
const usageScope = (url: URL): string => store.get(url.searchParams.get("c"))?.id ?? "default";

/** Pools and datasets: what there is, making more of it, and taking it away. */

export async function handleStorageRoutes(ctx: NasRouteContext): Promise<boolean> {
  const { path, method, url, req, res, nas } = ctx;

  /* --- pools --- */
  if (path === "/api/pools") {
    if (method === "GET") {
      const pools = await nas.call<PoolRow[]>("pool.query");
      // Remember how full each pool is, so there is a trend to read later.
      // Never a reason for the list itself to fail.
      try {
        const scope = usageScope(url);
        for (const p of pools) recordUsage(`${scope}:${p.name}`, p.allocated, p.size, Date.now(), SAMPLE_EVERY_MS);
      } catch (e) {
        console.error(`[forecast] could not record pool usage: ${e instanceof Error ? e.message : String(e)}`);
      }
      json(res, 200, pools.map(summarisePool));
      return true;
    }
    if (method === "POST") {
      const b = await bodyOf(req);
      // Checked against the NAS's own list, not the browser's: the drives must
      // still be unused, the name typed back, and any drive that holds
      // something acknowledged by name.
      const details = await nas.call<{ unused?: UnusedDisk[] }>("disk.details", [{ join_partitions: true }]);
      const { name, disks, spares } = checkPoolCreate(b, details.unused ?? []);
      const layout = String(b.layout ?? "STRIPE").toUpperCase();
      if (!["STRIPE", "MIRROR", "RAIDZ1", "RAIDZ2", "RAIDZ3"].includes(layout)) {
        throw new Error(`"${layout}" is not a layout this console builds.`);
      }
      json(res, 200, {
        jobId: await nas.startJob("pool.create", [
          {
            name,
            // One vdev of the requested type. Mixed-width topologies are a real
            // need but not one a form can express safely, so they stay in the
            // TrueNAS UI rather than being half-supported here.
            topology: { data: [{ type: layout, disks }], ...(spares.length ? { spares } : {}) },
            allow_duplicate_serials: false,
          },
        ]),
      });
      return true;
    }
  }

  // What to build from the drives not in any pool, in words a first-time
  // owner can weigh: space, and how many drives may die.
  if (path === "/api/pools/layouts" && method === "GET") {
    const details = await nas.call<{ unused?: UnusedDisk[] }>("disk.details", [{ join_partitions: true }]);
    const free = (details.unused ?? []).map((d) => ({
      name: d.name,
      size: d.size,
      type: d.type,
      model: d.model ?? null,
      serial: d.serial ?? null,
      // What building a pool over this drive would erase, or null.
      previous: previousContents(d),
    }));
    json(res, 200, { drives: free, options: recommendLayouts(free) });
    return true;
  }

  // How fast each pool is filling, and when it runs out at that rate.
  if (path === "/api/storage/forecast" && method === "GET") {
    const scope = usageScope(url);
    const pools = await nas.call<PoolRow[]>("pool.query");
    json(
      res,
      200,
      pools.map((p) => ({
        pool: p.name,
        size: p.size,
        used: p.allocated,
        ...forecast(history(`${scope}:${p.name}`), p.size, Date.now()),
      })),
    );
    return true;
  }

  /*
   * Pools the NAS can see on its drives but is not using.
   *
   * A pool that was disconnected (or came in on drives from another machine)
   * could only be brought back from the TrueNAS screen. Looking is a job on
   * the NAS that reads every drive's label, so it is asked for, not polled.
   */
  if (path === "/api/pools/importable" && method === "GET") {
    const found = await nas.runJob("pool.import_find", [], 120_000);
    if (found.state !== "SUCCESS") throw new Error(found.error ?? "The NAS could not look for pools to import.");
    const rows = Array.isArray(found.result) ? (found.result as Array<Record<string, unknown>>) : [];
    json(
      res,
      200,
      rows.map((r) => ({
        name: String(r.name ?? ""),
        guid: String(r.guid ?? ""),
        status: String(r.status ?? ""),
        hostname: typeof r.hostname === "string" ? r.hostname : null,
      })),
    );
    return true;
  }
  if (path === "/api/pools/import" && method === "POST") {
    const b = await bodyOf(req);
    const guid = str(b, "guid");
    // Only a pool the NAS itself just reported; the guid is not taken on trust.
    const found = await nas.runJob("pool.import_find", [], 120_000);
    const rows = Array.isArray(found.result) ? (found.result as Array<Record<string, unknown>>) : [];
    const row = rows.find((r) => String(r.guid) === guid);
    if (!row) throw new Error("That pool is not waiting to be imported. Look again and choose one from the list.");
    json(res, 200, { jobId: await nas.startJob("pool.import_pool", [{ guid }]), name: String(row.name ?? "") });
    return true;
  }

  const poolScrub = /^\/api\/pools\/([^/]+)\/scrub$/.exec(path);
  if (poolScrub && method === "POST") {
    json(res, 200, {
      jobId: await nas.startJob("pool.scrub", [await poolIdOf(nas, nameFromPath(poolScrub[1])), "START"]),
    });
    return true;
  }

  const poolMatch = /^\/api\/pools\/([^/]+)$/.exec(path);
  if (poolMatch && method === "DELETE") {
    const name = nameFromPath(poolMatch[1]);
    const b = await bodyOf(req);
    confirmed(b, name);
    json(res, 200, {
      jobId: await nas.startJob("pool.export", [
        await poolIdOf(nas, name),
        {
          // destroy=false keeps the data and merely detaches the pool, which is
          // recoverable by importing it again. Wiping is opt-in and separate.
          destroy: b.destroy === true,
          // cascade removes the shares and scheduled tasks that point at the
          // pool, and importing the pool again does not bring them back. It
          // used to be always on beside a promise that this was recoverable;
          // it is now the caller's explicit choice.
          cascade: b.cascade === true,
          restart_services: true,
        },
      ]),
    });
    return true;
  }

  /* --- datasets --- */
  if (path === "/api/datasets") {
    if (method === "GET") {
      const rows = await nas.call<Array<Record<string, unknown>>>("pool.dataset.query", [
        [["pool", "!=", "boot-pool"]],
        {
          extra: {
            flat: true,
            properties: [
              "used",
              "available",
              "referenced",
              "usedbydataset",
              "quota",
              "compressratio",
              "mountpoint",
              "encryption",
              "keyformat",
              // Without this one the NAS leaves `locked` out altogether, and a
              // locked folder was listed as open.
              "keystatus",
            ],
            retrieve_children: true,
          },
        },
      ]);
      json(
        res,
        200,
        rows.map((d) => datasetRow(d)),
      );
      return true;
    }
    if (method === "POST") {
      const b = await bodyOf(req);
      const payload: Record<string, unknown> = { name: str(b, "name"), type: String(b.type ?? "FILESYSTEM") };
      if (optStr(b, "comments")) payload.comments = optStr(b, "comments");
      if (optStr(b, "compression")) payload.compression = optStr(b, "compression");
      if (b.quota) payload.quota = Number(b.quota);
      if (payload.type === "VOLUME") {
        payload.volsize = Number(b.volsize ?? 0);
        payload.sparse = b.sparse === true;
      }
      // A folder that can be locked. Passphrase unless asked otherwise,
      // because a passphrase is something a household can keep and a hex
      // key on the same disks as the data protects nothing.
      //
      // "key" is the other kind: the NAS makes a key and keeps it, so the
      // folder opens by itself at every start. That protects a drive that is
      // sold or sent back, not a NAS that is carried off whole, and the key
      // has to be exported and kept or the data dies with the boot disk.
      if (b.encrypt === true) {
        const kind = b.encryptWith === undefined ? "passphrase" : String(b.encryptWith);
        if (kind !== "passphrase" && kind !== "key") throw new Error('"encryptWith" must be passphrase or key.');
        payload.encryption = true;
        payload.inherit_encryption = false;
        if (kind === "key") {
          payload.encryption_options = { generate_key: true, algorithm: "AES-256-GCM" };
        } else {
          const passphrase = str(b, "passphrase");
          if (passphrase.length < 8) throw new Error("A passphrase needs at least 8 characters.");
          payload.encryption_options = { generate_key: false, passphrase, algorithm: "AES-256-GCM" };
        }
      }
      json(res, 200, datasetRow(await nas.call<Record<string, unknown> | null>("pool.dataset.create", [payload])));
      return true;
    }
    if (method === "DELETE") {
      const id = url.searchParams.get("id");
      if (!id) throw new Error("Which dataset?");
      const b = await bodyOf(req);
      confirmed(b, id);
      json(
        res,
        200,
        await nas.call("pool.dataset.delete", [id, { recursive: b.recursive === true, force: b.force === true }]),
      );
      return true;
    }
    if (method === "PUT") {
      const id = url.searchParams.get("id");
      if (!id) throw new Error("Which dataset?");
      const b = await bodyOf(req);
      const patch: Record<string, unknown> = {};
      // An empty comment is a comment being cleared, not one left alone.
      if (typeof b.comments === "string") patch.comments = b.comments.trim();
      if (optStr(b, "compression")) patch.compression = optStr(b, "compression");
      if (b.quota !== undefined) patch.quota = b.quota === null ? 0 : Number(b.quota);
      json(res, 200, datasetRow(await nas.call<Record<string, unknown> | null>("pool.dataset.update", [id, patch])));
      return true;
    }
  }

  return false;
}
