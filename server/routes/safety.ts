import { bodyOf, confirmed, json, optStr, str, underMnt } from "../http.js";
import { poolIdOf, type PoolRow } from "../nas-shapes.js";
import type { NasRouteContext } from "./context.js";
import { cronOf } from "./snapshots.js";

/**
 * Whether the data is safe, and the things that make it so.
 *
 * A NAS is bought for one reason, and TrueNAS scatters the evidence across
 * six screens: scrub schedules under Data Protection, SMART tests under
 * Disks, cloud sync and replication under their own tabs, encryption per
 * dataset, the UPS under Services. This gathers them into one answer and
 * offers the two-or-three-field version of each: a monthly scrub, a weekly
 * short test, a nightly copy to a bucket or a second pool.
 */

interface Task extends Record<string, unknown> {
  id: number;
  enabled?: boolean;
  schedule?: Record<string, string>;
  job?: { state?: string; time_finished?: { $date: number } } | null;
  state?: { state?: string; datetime?: { $date: number } } | null;
}

/**
 * The row a removal is about, and the name that must be typed back for it.
 *
 * The name is read from the NAS, never from the request: a request that names
 * its own confirmation confirms nothing.
 */
async function taskNamed(
  nas: NasRouteContext["nas"],
  method: string,
  id: number,
  nameOf: (t: Task) => string,
): Promise<string> {
  const rows = await nas.call<Task[]>(method, [[["id", "=", id]]]);
  const row = (rows ?? []).find((t) => t.id === id);
  if (!row) throw new Error("That schedule is not there any more.");
  return nameOf(row);
}

export const scrubName = (t: Task): string => String(t.pool_name ?? t.pool ?? t.id);
export const smartName = (t: Task): string => String(t.desc || "").trim() || `self-test ${t.id}`;
export const cloudName = (t: Task): string => String(t.description || "").trim() || `cloud task ${t.id}`;
export const replName = (t: Task): string => String(t.name || "").trim() || `copy ${t.id}`;

const when = (t: Task) => t.job?.time_finished?.$date ?? t.state?.datetime?.$date ?? null;
const stateOf = (t: Task) => t.job?.state ?? t.state?.state ?? null;

/*
 * One row of each list, as the page shows it. The routes that make a schedule
 * answer with the same row: what the NAS hands back from a create is its whole
 * record, and for a cloud task that record carries the account's secret key.
 */
const scrubRow = (t: Task, pool: string) => ({
  id: t.id,
  pool,
  schedule: t.schedule,
  enabled: t.enabled !== false,
  description: t.description ?? "",
  confirmName: scrubName({ ...t, pool_name: pool }),
});
const smartRow = (t: Task) => ({
  id: t.id,
  type: t.type,
  allDisks: t.all_disks === true,
  disks: Array.isArray(t.disks) ? t.disks.length : 0,
  schedule: t.schedule,
  description: t.desc ?? "",
  confirmName: smartName(t),
});
const cloudRow = (t: Task) => {
  const cred = t.credentials as { name?: string; provider?: string | { type?: string } } | undefined;
  const attrs = (t.attributes ?? {}) as Record<string, unknown>;
  return {
    id: t.id,
    description: t.description ?? "",
    path: t.path,
    direction: t.direction === "PULL" ? "PULL" : "PUSH",
    transferMode: String(t.transfer_mode ?? "COPY"),
    confirmName: cloudName(t),
    provider: typeof cred?.provider === "string" ? cred.provider : (cred?.provider?.type ?? ""),
    credential: cred?.name ?? "",
    bucket: attrs.bucket ?? null,
    folder: attrs.folder ?? "",
    schedule: t.schedule,
    enabled: t.enabled !== false,
    state: stateOf(t),
    lastAt: when(t),
  };
};
const replRow = (t: Task) => ({
  id: t.id,
  name: t.name,
  transport: t.transport,
  source: Array.isArray(t.source_datasets) ? t.source_datasets : [],
  target: t.target_dataset,
  schedule: t.schedule,
  enabled: t.enabled !== false,
  state: stateOf(t),
  lastAt: when(t),
  confirmName: replName(t),
});

/**
 * What a provider says when it will not have the key, in the spellings S3, B2
 * and Storj use. Creating a cloud task tries the account against the bucket,
 * and a wrong key comes back as the provider's own error under a NAS field
 * name — true, and no help to somebody who only pasted a key.
 */
const ACCOUNT_REFUSED =
  /InvalidAccessKeyId|SignatureDoesNotMatch|InvalidClientTokenId|AccessDenied|bad_auth_token|unauthori[sz]ed|forbidden|credential|\b40[13]\b/i;

export async function handleSafetyRoutes(ctx: NasRouteContext): Promise<boolean> {
  const { path, method, req, res, nas } = ctx;
  if (!path.startsWith("/api/safety") && !path.startsWith("/api/datasets/")) return false;

  if (path === "/api/safety" && method === "GET") {
    const q = <T>(m: string, params: unknown[] = []) => nas.call<T>(m, params).catch(() => null);
    const [pools, scrubs, smart, cloud, creds, repl, snapTasks, datasets, ups, services] = await Promise.all([
      q<PoolRow[]>("pool.query"),
      q<Task[]>("pool.scrub.query"),
      q<Task[]>("smart.test.query"),
      q<Task[]>("cloudsync.query"),
      q<Array<Record<string, unknown>>>("cloudsync.credentials.query"),
      q<Task[]>("replication.query"),
      q<Task[]>("pool.snapshottask.query"),
      q<Array<Record<string, unknown>>>("pool.dataset.query", [
        [["encrypted", "=", true]],
        // The NAS answers with what was asked for and nothing more: `encrypted`
        // only when "encryption" is among the properties, `locked` only when
        // "keystatus" is there as well. Asked for "keyformat" alone, a real
        // 25.04 had no `encrypted` to filter on and this list came back empty.
        { extra: { flat: true, properties: ["encryption", "keyformat", "keystatus"], retrieve_children: true } },
      ]),
      q<Record<string, unknown>>("ups.config"),
      q<Array<{ service: string; state: string; enable: boolean }>>("service.query"),
    ]);
    const poolName = (id: unknown) =>
      (pools ?? []).find((p) => (p as unknown as { id: number }).id === id)?.name ?? String(id);
    json(res, 200, {
      pools: (pools ?? []).map((p) => ({
        name: p.name,
        healthy: p.healthy,
        lastScrub:
          p.scan?.function === "SCRUB" && p.scan.state === "FINISHED" ? (p.scan.end_time?.$date ?? null) : null,
        scrubErrors: (p.scan as { errors?: number } | null)?.errors ?? 0,
      })),
      scrubs: (scrubs ?? []).map((t) => scrubRow(t, (t.pool_name as string) ?? poolName(t.pool))),
      smartTests: (smart ?? []).map(smartRow),
      cloud: (cloud ?? []).map(cloudRow),
      credentials: (creds ?? []).map((c) => ({
        id: c.id,
        name: c.name,
        provider: typeof c.provider === "string" ? c.provider : ((c.provider as { type?: string })?.type ?? ""),
      })),
      replication: (repl ?? []).map(replRow),
      snapshotTasks: (snapTasks ?? []).filter((t) => t.enabled !== false).length,
      encrypted: (datasets ?? []).map((d) => ({
        id: d.id,
        name: d.name,
        locked: d.locked === true,
        keyFormat: ((d.key_format ?? d.keyformat) as { value?: string } | undefined)?.value ?? null,
      })),
      ups: {
        service: (services ?? []).find((s) => s.service === "ups") ?? null,
        mode: ups?.mode ?? null,
        driver: ups?.driver ?? null,
        port: ups?.port ?? null,
      },
    });
    return true;
  }

  /* --- scrub schedules --- */
  if (path === "/api/safety/scrubs" && method === "POST") {
    const b = await bodyOf(req);
    const pool = str(b, "pool");
    const made = await nas.call<Task | null>("pool.scrub.create", [
      {
        pool: await poolIdOf(nas, pool),
        // Skip when the last scrub was recent; 35 days makes a monthly
        // schedule scrub exactly once a month however the calendar falls.
        threshold: Number(b.threshold ?? 35),
        description: optStr(b, "description") ?? `Monthly scrub of ${pool}`,
        schedule: cronOf(b.schedule ?? { minute: "0", hour: "3", dom: "1" }),
        enabled: true,
      },
    ]);
    json(res, 200, scrubRow(made ?? ({} as Task), pool));
    return true;
  }
  const scrubDel = /^\/api\/safety\/scrubs\/(\d+)$/.exec(path);
  if (scrubDel && method === "DELETE") {
    const id = Number(scrubDel[1]);
    const pools = await nas.call<Array<{ id: number; name: string }>>("pool.query").catch(() => []);
    confirmed(
      await bodyOf(req),
      await taskNamed(nas, "pool.scrub.query", id, (t) =>
        scrubName({ ...t, pool_name: t.pool_name ?? (pools ?? []).find((p) => p.id === t.pool)?.name }),
      ),
    );
    await nas.call("pool.scrub.delete", [Number(scrubDel[1])]);
    json(res, 200, { ok: true });
    return true;
  }

  /* --- SMART test schedules --- */
  if (path === "/api/safety/smart-tests" && method === "POST") {
    const b = await bodyOf(req);
    const type = String(b.type ?? "SHORT").toUpperCase();
    if (!["SHORT", "LONG"].includes(type)) throw new Error('"type" must be SHORT or LONG.');
    // SMART schedules have no minute field; the NAS runs them on the hour.
    const { minute: _m, ...schedule } = cronOf(
      b.schedule ?? (type === "SHORT" ? { hour: "2", dow: "0" } : { hour: "2", dom: "15" }),
    );
    const made = await nas.call<Task | null>("smart.test.create", [
      {
        disks: [],
        all_disks: true,
        type,
        desc: optStr(b, "description") ?? `${type === "SHORT" ? "Weekly short" : "Monthly long"} self-test`,
        schedule,
      },
    ]);
    json(res, 200, smartRow(made ?? ({} as Task)));
    return true;
  }
  const smartDel = /^\/api\/safety\/smart-tests\/(\d+)$/.exec(path);
  if (smartDel && method === "DELETE") {
    confirmed(await bodyOf(req), await taskNamed(nas, "smart.test.query", Number(smartDel[1]), smartName));
    await nas.call("smart.test.delete", [Number(smartDel[1])]);
    json(res, 200, { ok: true });
    return true;
  }

  /* --- cloud backup --- */
  if (path === "/api/safety/cloud/credentials" && method === "POST") {
    const b = await bodyOf(req);
    const provider = String(b.provider ?? "").toUpperCase();
    const attrs = (b.attributes ?? {}) as Record<string, unknown>;
    const wanted: Record<string, string[]> = {
      B2: ["account", "key"],
      S3: ["access_key_id", "secret_access_key"],
      STORJ_IX: ["access_key_id", "secret_access_key"],
    };
    if (!wanted[provider]) throw new Error(`"provider" must be one of ${Object.keys(wanted).join(", ")}.`);
    for (const k of wanted[provider]) if (!optStr(attrs, k)) throw new Error(`"${k}" is required for ${provider}.`);
    const made = await nas
      .call<Record<string, unknown>>("cloudsync.credentials.create", [
        { name: str(b, "name"), provider: { type: provider, ...attrs } },
      ])
      // 25.04 takes provider as an object; older middleware took the type and attributes apart.
      .catch(() =>
        nas.call<Record<string, unknown>>("cloudsync.credentials.create", [
          { name: str(b, "name"), provider, attributes: attrs },
        ]),
      );
    // The NAS answers with the whole record, secret key included. The browser
    // just sent that key; it does not need it read back.
    json(res, 200, { id: { id: made?.id, name: made?.name, provider } });
    return true;
  }
  if (path === "/api/safety/cloud" && method === "POST") {
    const b = await bodyOf(req);
    const direction = b.direction === "PULL" ? "PULL" : "PUSH";
    const transferMode = b.transferMode === "SYNC" ? "SYNC" : "COPY";
    // A cloud task reads or writes whatever path it is given, as root. Keep it
    // to the pools, like every other path the console takes.
    const localPath = underMnt(str(b, "path"));
    if (localPath === "/mnt") throw new Error("Choose a folder inside a pool, not /mnt itself.");
    // Anything that writes or deletes here rather than there is not a backup:
    // a pull overwrites local files, and a sync deletes whatever the other
    // side does not have. Both need the folder typed back.
    if (direction === "PULL" || transferMode === "SYNC") confirmed(b, localPath);
    const credential = Number(b.credential);
    if (!Number.isInteger(credential) || credential <= 0) throw new Error("Choose the cloud account to use.");
    const made = await nas
      .call<Task | null>("cloudsync.create", [
        {
          description: str(b, "description"),
          path: localPath,
          credentials: credential,
          direction,
          // COPY leaves what is already in the bucket alone; SYNC would delete
          // there whatever was deleted here, which is the one thing a backup
          // must not do by default.
          transfer_mode: transferMode,
          attributes: { bucket: str(b, "bucket"), folder: optStr(b, "folder") ?? "" },
          schedule: cronOf(b.schedule ?? { minute: "0", hour: "1" }),
          enabled: true,
          snapshot: b.snapshot !== false,
        },
      ])
      .catch((e: unknown) => {
        const said = e instanceof Error ? e.message : String(e);
        if (!ACCOUNT_REFUSED.test(said)) throw e;
        // The NAS's field name in front of the provider's answer says nothing
        // to the person; the provider's own words stay, because they are the
        // only clue to which part of the key is wrong.
        const reason = said.replace(/^\[[A-Z]+\]\s*/, "").replace(/^cloud_sync_create\.[\w.]+:\s*/, "");
        throw new Error(`The cloud account was refused: ${reason}`, { cause: e });
      });
    json(res, 200, cloudRow(made ?? ({} as Task)));
    return true;
  }
  const cloudRun = /^\/api\/safety\/cloud\/(\d+)\/run$/.exec(path);
  if (cloudRun && method === "POST") {
    const id = Number(cloudRun[1]);
    const rows = await nas.call<Task[]>("cloudsync.query", [[["id", "=", id]]]);
    const task = (rows ?? []).find((t) => t.id === id);
    if (!task) throw new Error("That cloud task is not there any more.");
    // Running a push-and-copy is harmless at any hour. Running a pull, or a
    // sync, changes or deletes files, so it is confirmed like a removal.
    if (task.direction === "PULL" || task.transfer_mode === "SYNC" || task.transfer_mode === "MOVE") {
      confirmed(await bodyOf(req), cloudName(task));
    }
    json(res, 200, { jobId: await nas.startJob("cloudsync.sync", [Number(cloudRun[1])]) });
    return true;
  }
  const cloudDel = /^\/api\/safety\/cloud\/(\d+)$/.exec(path);
  if (cloudDel && method === "DELETE") {
    confirmed(await bodyOf(req), await taskNamed(nas, "cloudsync.query", Number(cloudDel[1]), cloudName));
    await nas.call("cloudsync.delete", [Number(cloudDel[1])]);
    json(res, 200, { ok: true });
    return true;
  }

  /* --- replication to a second pool --- */
  if (path === "/api/safety/replication" && method === "POST") {
    const b = await bodyOf(req);
    const source = str(b, "source");
    const target = str(b, "target");
    if (target === source || target.startsWith(`${source}/`))
      throw new Error("The copy cannot live inside what it copies.");
    const made = await nas.call<Task | null>("replication.create", [
      {
        name: optStr(b, "name") ?? `Copy ${source} to ${target}`,
        direction: "PUSH",
        transport: "LOCAL",
        source_datasets: [source],
        target_dataset: target,
        recursive: b.recursive !== false,
        auto: true,
        schedule: cronOf(b.schedule ?? { minute: "0", hour: "4" }),
        // Keep on the copy what is kept on the source: expiring a snapshot
        // here expires it there too, so the copy never outgrows the original.
        retention_policy: "SOURCE",
        name_regex: ".*",
        readonly: "SET",
        enabled: true,
      },
    ]);
    json(res, 200, replRow(made ?? ({} as Task)));
    return true;
  }
  const replRun = /^\/api\/safety\/replication\/(\d+)\/run$/.exec(path);
  if (replRun && method === "POST") {
    json(res, 200, { jobId: await nas.startJob("replication.run", [Number(replRun[1])]) });
    return true;
  }
  const replDel = /^\/api\/safety\/replication\/(\d+)$/.exec(path);
  if (replDel && method === "DELETE") {
    confirmed(await bodyOf(req), await taskNamed(nas, "replication.query", Number(replDel[1]), replName));
    await nas.call("replication.delete", [Number(replDel[1])]);
    json(res, 200, { ok: true });
    return true;
  }

  /* --- locked folders --- */
  const dsAction = /^\/api\/datasets\/(lock|unlock|export-key)$/.exec(path);
  if (dsAction && method === "POST") {
    const b = await bodyOf(req);
    const id = str(b, "id");
    if (dsAction[1] === "lock") {
      // Locking makes every file inside unreadable until the passphrase is
      // entered again; the name typed back is the pause before that.
      confirmed(b, id);
      json(res, 200, { jobId: await nas.startJob("pool.dataset.lock", [id, { force_umount: b.force === true }]) });
      return true;
    }
    if (dsAction[1] === "unlock") {
      // A folder is unlocked with whichever it was encrypted with.
      const key = optStr(b, "key");
      const secret = key ? { key } : { passphrase: str(b, "passphrase") };
      const result = await nas.runJob("pool.dataset.unlock", [
        id,
        { datasets: [{ name: id, ...secret }], recursive: true },
      ]);
      const r = result.result as { failed?: Record<string, unknown>; unlocked?: string[] } | null;
      if (r?.failed && Object.keys(r.failed).length)
        throw new Error(key ? "That key did not unlock it." : "That passphrase did not unlock it.");
      json(res, 200, { ok: true, unlocked: r?.unlocked ?? [id] });
      return true;
    }
    confirmed(b, id);
    // Asked first, because the NAS's own refusal is "does not have it's own
    // encryption key", which says neither why nor what to do instead.
    const [row] =
      (await nas
        .call<Array<Record<string, unknown>>>("pool.dataset.query", [
          [["id", "=", id]],
          { extra: { properties: ["keyformat", "encryptionroot"], retrieve_children: false } },
        ])
        .catch(() => null)) ?? [];
    const format = ((row?.key_format ?? row?.keyformat) as { value?: string } | undefined)?.value;
    if (String(format ?? "").toUpperCase() === "PASSPHRASE") {
      throw new Error(
        `${id} is locked with a passphrase, so there is no key to export. The passphrase is the key: keep it somewhere safe.`,
      );
    }
    const root = row?.encryption_root;
    if (typeof root === "string" && root !== id) {
      throw new Error(`${id} is encrypted as part of ${root} and has no key of its own. Export the key of ${root}.`);
    }
    const key = await nas.runJob("pool.dataset.export_key", [id]);
    if (!key.result) {
      throw new Error(
        "The NAS gave no key. A folder locked with a passphrase has none to export, and a locked one must be unlocked first.",
      );
    }
    json(res, 200, { key: key.result });
    return true;
  }

  return false;
}
