import { bodyOf, confirmed, json, optStr, str } from "../http.js";
import { epochMs, num } from "../nas-shapes.js";
import type { NasRouteContext } from "./context.js";

/** Snapshots: taking, listing, rolling back, cloning, holding, copying elsewhere, and scheduling. */

export async function handleSnapshotRoutes(ctx: NasRouteContext): Promise<boolean> {
  const { path, method, url, req, res, nas } = ctx;

  /* --- snapshots --- */
  if (path === "/api/snapshots") {
    if (method === "GET") {
      const dataset = url.searchParams.get("dataset");
      const filters: unknown[] = [["pool", "!=", "boot-pool"]];
      // A dataset filter has to match the dataset itself and its children,
      // which is what an operator means by "snapshots of tank14/media".
      if (dataset) filters.push(["dataset", "^", dataset]);
      // Every snapshot, a page at a time.
      //
      // This used to ask for the first 500 sorted by name, descending. Names
      // start with the dataset, so on a NAS with hourly snapshots the datasets
      // early in the alphabet were simply absent — nothing to roll back to,
      // and no word that anything was missing.
      const found: Array<Record<string, unknown>> = [];
      let truncated = false;
      let firstOfLastPage: unknown;
      for (let offset = 0; ; offset += SNAPSHOT_PAGE) {
        const page = await nas.call<Array<Record<string, unknown>>>("zfs.snapshot.query", [
          // holds only appear when asked for; without extra the field is absent
          // and every snapshot looks deletable, including ones ZFS will refuse.
          filters,
          { extra: { holds: true }, limit: SNAPSHOT_PAGE, offset, order_by: ["name"] },
        ]);
        // A NAS that ignores `offset` would hand back the same page for ever.
        if (page.length && page[0].name === firstOfLastPage) break;
        firstOfLastPage = page[0]?.name;
        found.push(...page);
        if (page.length < SNAPSHOT_PAGE) break;
        if (found.length >= SNAPSHOT_MAX) {
          truncated = true;
          break;
        }
      }
      // The prefix filter above is only the NAS narrowing the list. A prefix
      // also matches a neighbour — "tank/media" is the start of "tank/media2" —
      // so what counts as "this dataset and its children" is decided here.
      const snaps = dataset
        ? found.filter((s) => s.dataset === dataset || String(s.dataset).startsWith(`${dataset}/`))
        : found;
      const items = snaps
        .map(snapshotRow)
        // Newest first, by when it was taken rather than by what it is called.
        .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || String(a.name).localeCompare(String(b.name)));
      // ?full=1 says how many there are and whether the list was cut short.
      // The bare array stays for callers that only want the rows.
      if (url.searchParams.get("full") === "1") json(res, 200, { items, total: items.length, truncated });
      else json(res, 200, items);
      return true;
    }
    if (method === "POST") {
      const b = await bodyOf(req);
      const payload: Record<string, unknown> = { dataset: str(b, "dataset"), recursive: b.recursive === true };
      // Either an explicit name or a strftime schema, never both — the NAS
      // rejects a create carrying the two of them.
      if (optStr(b, "namingSchema")) payload.naming_schema = optStr(b, "namingSchema");
      else payload.name = optStr(b, "name") ?? defaultSnapshotName();
      json(
        res,
        200,
        snapshotRow((await nas.call<Record<string, unknown> | null>("zfs.snapshot.create", [payload])) ?? {}),
      );
      return true;
    }
    if (method === "DELETE") {
      const id = url.searchParams.get("id");
      if (!id) throw new Error("Which snapshot?");
      const b = await bodyOf(req);
      confirmed(b, id);
      try {
        json(
          res,
          200,
          await nas.call("zfs.snapshot.delete", [id, { recursive: b.recursive === true, defer: b.defer === true }]),
        );
      } catch (e) {
        // What the NAS says here is about an option nobody on this page set.
        const m = /has dependent clones: (.+?)\s*$/m.exec(e instanceof Error ? e.message : "");
        if (m) {
          throw new Error(
            `${id} cannot be deleted yet: ${m[1]} was made from it and still depends on it. Delete that folder first, or keep the snapshot.`,
            { cause: e },
          );
        }
        throw e;
      }
      return true;
    }
  }

  if (path === "/api/snapshots/rollback" && method === "POST") {
    const b = await bodyOf(req);
    const id = str(b, "id");
    confirmed(b, id);
    // force unmounts whatever is using the dataset; recursive_clones also
    // destroys clones that depend on newer snapshots. Both are opt-in because
    // either one silently throws away more than the operator asked for.
    try {
      json(
        res,
        200,
        await nas.call("zfs.snapshot.rollback", [
          id,
          {
            force: b.force === true,
            recursive: b.newer === true,
            recursive_clones: b.clones === true,
          },
        ]),
      );
    } catch (e) {
      const text = e instanceof Error ? e.message : "";
      if (/more recent snapshots or bookmarks exist/.test(text)) {
        const newer = text
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.includes("@") && !l.startsWith("[") && !l.startsWith("use "));
        throw new Error(
          `There are newer snapshots than ${id}${newer.length ? ` (${newer.join(", ")})` : ""}. Going back this far deletes them; choose “also delete newer snapshots” to do that.`,
          { cause: e },
        );
      }
      throw e;
    }
    return true;
  }

  if (path === "/api/snapshots/clone" && method === "POST") {
    const b = await bodyOf(req);
    // A clone is the safe way back into a snapshot: the new dataset is writable
    // and the original is untouched, so it can be compared before anything is
    // rolled back.
    json(
      res,
      200,
      await nas.call("zfs.snapshot.clone", [
        {
          snapshot: str(b, "id"),
          dataset_dst: str(b, "target"),
        },
      ]),
    );
    return true;
  }

  const snapHold = /^\/api\/snapshots\/(hold|release)$/.exec(path);
  if (snapHold && method === "POST") {
    const b = await bodyOf(req);
    await nas.call(`zfs.snapshot.${snapHold[1]}`, [str(b, "id")]);
    json(res, 200, { ok: true });
    return true;
  }

  if (path === "/api/snapshots/copy" && method === "POST") {
    const b = await bodyOf(req);
    const source = str(b, "source");
    const target = str(b, "target");
    if (target === source || target.startsWith(`${source}/`)) {
      throw new Error("The destination cannot be inside the dataset being copied.");
    }
    // Where the snapshots are kept.
    //
    // ZFS snapshots live inside the dataset they were taken from, so "store
    // them somewhere else" means replicating them to another dataset — usually
    // on a second pool, so that losing the first pool does not take the
    // snapshots with it. LOCAL transport is a send/recv on this same machine,
    // which needs no SSH credential.
    json(res, 200, {
      jobId: await nas.startJob("replication.run_onetime", [
        {
          direction: "PUSH",
          transport: "LOCAL",
          source_datasets: [source],
          target_dataset: target,
          recursive: b.recursive === true,
          retention_policy: "NONE",
          name_regex: ".*",
          readonly: "IGNORE",
        },
      ]),
    });
    return true;
  }

  /* --- scheduled snapshots, with retention --- */
  if (path === "/api/snapshot-tasks") {
    if (method === "GET") {
      const tasks = await nas.call<Array<Record<string, unknown>>>("pool.snapshottask.query");
      json(res, 200, tasks.map(taskRow));
      return true;
    }
    if (method === "POST") {
      const b = await bodyOf(req);
      const made = await nas.call<Record<string, unknown> | null>("pool.snapshottask.create", [
        {
          dataset: str(b, "dataset"),
          recursive: b.recursive === true,
          enabled: b.enabled !== false,
          naming_schema: optStr(b, "namingSchema") ?? "auto-%Y-%m-%d_%H-%M",
          lifetime_value: Math.max(1, Number(b.lifetimeValue ?? 2)),
          lifetime_unit: String(b.lifetimeUnit ?? "WEEK"),
          schedule: cronOf(b.schedule),
          allow_empty: b.allowEmpty !== false,
        },
      ]);
      json(res, 200, taskRow(made ?? {}));
      return true;
    }
    if (method === "PUT") {
      const b = await bodyOf(req);
      const existing = await taskOf(nas, Number(url.searchParams.get("id")));
      const saved = await nas.call<Record<string, unknown> | null>("pool.snapshottask.update", [
        existing.id,
        taskPatch(existing, b),
      ]);
      json(res, 200, taskRow(saved ?? {}));
      return true;
    }
    if (method === "DELETE") {
      const existing = await taskOf(nas, Number(url.searchParams.get("id")));
      const b = await bodyOf(req);
      // The dataset the schedule covers, as the NAS has it — checked here and
      // not only in the browser.
      confirmed(b, String(existing.dataset));
      json(res, 200, await nas.call("pool.snapshottask.delete", [existing.id]));
      return true;
    }
  }

  const taskRun = /^\/api\/snapshot-tasks\/(\d+)\/run$/.exec(path);
  if (taskRun && method === "POST") {
    const task = await taskOf(nas, Number(taskRun[1]));
    // Looked at before the run: afterwards a snapshot that was taken would
    // itself be the reason nothing has been written since.
    const idle =
      task.allow_empty === false && (await nothingWritten(nas, String(task.dataset), task.recursive === true));
    await nas.call("pool.snapshottask.run", [task.id]);
    // A schedule set to skip when nothing changed answers a run with nothing
    // at all, which on the page was a button that did not work.
    json(
      res,
      200,
      idle
        ? { ok: true, taken: false, message: "Nothing changed since the last snapshot, so no snapshot was taken." }
        : { ok: true, taken: true },
    );
    return true;
  }

  return false;
}

/** One snapshot, as the list shows it; taking one answers with the same row. */
function snapshotRow(s: Record<string, unknown>) {
  const props = (s.properties ?? {}) as Record<string, { value?: string; parsed?: unknown }>;
  return {
    name: s.name,
    dataset: s.dataset ?? String(s.name).split("@")[0],
    snapshot: s.snapshot_name ?? String(s.name).split("@")[1],
    used: num(props.used),
    referenced: num(props.referenced),
    createdAt: epochMs(props.creation?.parsed),
    held: Object.keys((s.holds ?? {}) as Record<string, unknown>).length > 0,
  };
}

/** One schedule, as the list shows it. */
function taskRow(t: Record<string, unknown>) {
  return {
    id: t.id,
    dataset: t.dataset,
    recursive: t.recursive,
    enabled: t.enabled,
    namingSchema: t.naming_schema,
    lifetimeValue: t.lifetime_value,
    lifetimeUnit: t.lifetime_unit,
    schedule: t.schedule,
    allowEmpty: t.allow_empty,
    state: (t.state as { state?: string })?.state ?? null,
  };
}

/**
 * Whether nothing has been written to a dataset since its last snapshot.
 *
 * ZFS keeps the figure itself, as `written`: the bytes that have changed since
 * the newest snapshot. A recursive schedule covers the datasets underneath as
 * well, so all of them have to be at zero. Anything that cannot be read counts
 * as "something may have changed".
 */
async function nothingWritten(nas: NasRouteContext["nas"], dataset: string, recursive: boolean): Promise<boolean> {
  const rows = await nas
    .call<Array<{ id?: string; properties?: { written?: { parsed?: unknown } } }>>("zfs.dataset.query", [
      [["id", "^", dataset]],
      { extra: { flat: true, properties: ["written"] } },
    ])
    .catch(() => null);
  const covered = (rows ?? []).filter((d) => d.id === dataset || (recursive && String(d.id).startsWith(`${dataset}/`)));
  return covered.length > 0 && covered.every((d) => d.properties?.written?.parsed === 0);
}

/** How many snapshots are asked for at a time, and where the console stops. */
const SNAPSHOT_PAGE = 1000;
const SNAPSHOT_MAX = 50_000;

type TaskRow = Record<string, unknown> & { id: number };

async function taskOf(nas: NasRouteContext["nas"], id: number): Promise<TaskRow> {
  if (!id) throw new Error("Which schedule?");
  const rows = await nas.call<TaskRow[]>("pool.snapshottask.query", [[["id", "=", id]]]);
  const row = rows.find((r) => Number(r.id) === id);
  if (!row) throw new Error("That schedule no longer exists.");
  return row;
}

/**
 * The change an edit makes to a schedule: only what the form sent.
 *
 * The edit used to rebuild the whole task from defaults, so a schedule made in
 * TrueNAS with "skip when nothing changed" or a time window lost both the
 * first time anything about it was saved here. What the request does not
 * mention is left as the NAS has it.
 */
export function taskPatch(existing: Record<string, unknown>, b: Record<string, unknown>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (typeof b.dataset === "string" && b.dataset.trim()) patch.dataset = b.dataset.trim();
  if (typeof b.recursive === "boolean") patch.recursive = b.recursive;
  if (typeof b.enabled === "boolean") patch.enabled = b.enabled;
  if (typeof b.namingSchema === "string" && b.namingSchema.trim()) patch.naming_schema = b.namingSchema.trim();
  if (b.lifetimeValue !== undefined) patch.lifetime_value = Math.max(1, Number(b.lifetimeValue) || 1);
  if (typeof b.lifetimeUnit === "string") patch.lifetime_unit = b.lifetimeUnit;
  if (typeof b.allowEmpty === "boolean") patch.allow_empty = b.allowEmpty;
  if (b.schedule && typeof b.schedule === "object") {
    // begin and end — the hours a schedule is allowed to run in — are not
    // cron fields and the form does not carry them, so they come from the
    // task as it stands.
    const was = (existing.schedule ?? {}) as Record<string, unknown>;
    const sent = b.schedule as Record<string, unknown>;
    const window: Record<string, string> = {};
    for (const k of ["begin", "end"]) {
      const v = typeof sent[k] === "string" ? sent[k] : was[k];
      if (typeof v === "string" && /^\d{1,2}:\d{2}$/.test(v)) window[k] = v;
    }
    patch.schedule = { ...cronOf({ ...was, ...sent }), ...window };
  }
  return patch;
}

/**
 * "manual-2026-08-24_14-05" — sortable, and obvious months later.
 *
 * Local time, not UTC: the operator taking the snapshot is reading the clock on
 * the wall, and a name an hour off from the event they are snapshotting around
 * is worse than useless.
 */
function defaultSnapshotName(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `manual-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}`;
}

/** The five cron fields the NAS wants, defaulted so a partial schedule is still valid. */
export function cronOf(v: unknown): Record<string, string> {
  const s = (v ?? {}) as Record<string, unknown>;
  const field = (k: string, fallback: string): string => {
    const raw = s[k];
    const out = typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
    // Cron fields reach the NAS as strings; anything outside this alphabet is a
    // mistake worth catching here rather than as a schema error later.
    if (!/^[0-9*,\-/]+$/.test(out)) throw new Error(`"${out}" is not a valid schedule field.`);
    return out;
  };
  return {
    minute: field("minute", "00"),
    hour: field("hour", "*"),
    dom: field("dom", "*"),
    month: field("month", "*"),
    dow: field("dow", "*"),
  };
}
