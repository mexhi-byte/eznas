import { useState } from "react";
import { bytes, useResource } from "./api";
import { Empty, ErrorBanner, Loading } from "./components";
import { DiskHealthModal } from "./disk-health";
import { ReplaceDiskWizard } from "./replace-disk";
import { useJobs } from "./confirm-extras";
import type { PoolSummary } from "./storage";

interface Disk {
  name: string;
  model: string;
  serial: string;
  size: number;
  type: string;
  rpm: number | null;
  pool: string | null;
  inUse: boolean;
  tempC: number | null;
  /** Why there is no reading, when there is none. */
  tempNote: string | null;
  status: string | null;
  health: { level: "ok" | "warn" | "bad"; reasons: string[] };
}

/**
 * The drives, drawn.
 *
 * "4 attached disks" is a true sentence that answers nothing. What people want
 * to know is which physical drive is in which pool, how they are grouped, and
 * which one is the problem — all of which is shape, not a number. Every tile is
 * a real device and opens its health.
 */
export function DriveMapPage() {
  const { data: pools, error, loading } = useResource<PoolSummary[]>("/api/pools", 30_000);
  const { data: disks, error: disksError } = useResource<Disk[]>("/api/disks", 30_000);
  const [inspecting, setInspecting] = useState<string | null>(null);
  const [replacingIn, setReplacingIn] = useState<string | null>(null);
  const { add: addJob, tray } = useJobs();
  // Whether the list of physical drives has arrived. Until it has, a pool
  // member with no details is "not known yet", not "missing": the two requests
  // are separate, and a slow or failed /api/disks used to paint every drive in
  // every pool red.
  const known = disks !== null && disks !== undefined;

  const byName = new Map((disks ?? []).map((d) => [d.name, d]));
  const claimed = new Set(
    (pools ?? []).flatMap((p) => [
      ...p.vdevs.flatMap((v) => v.disks.map((d) => d.disk)),
      ...p.cache,
      ...p.log,
      ...p.spare,
    ]),
  );
  const spare = (disks ?? []).filter((d) => !claimed.has(d.name) && !d.inUse);
  // pool.query does not return boot-pool, so the drive TrueNAS itself lives on
  // belongs to no vdev here. It still exists, and a map that quietly leaves out
  // a physical drive is worse than no map.
  const system = (disks ?? []).filter((d) => !claimed.has(d.name) && d.inUse);
  const total = (disks ?? []).reduce((s, d) => s + d.size, 0);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Drive array map</h1>
          <div className="page-sub">
            {disks ? `${disks.length} drives · ${bytes(total)} of raw capacity · click any drive for its health` : " "}
          </div>
        </div>
      </div>

      {error && <ErrorBanner>{error}</ErrorBanner>}
      {disksError && !known && (
        <ErrorBanner>
          The pools loaded but the list of drives did not ({disksError}), so sizes, temperatures and health are not
          shown below. The drives are not missing.
        </ErrorBanner>
      )}
      {loading && !pools && <Loading rows={3} />}

      {pools?.map((pool) => {
        const pct = pool.size ? (pool.allocated / pool.size) * 100 : 0;
        return (
          <section key={pool.name} className="map-pool">
            <div className="map-pool-head">
              <div>
                <h2>{pool.name}</h2>
                <span className={`pill ${pool.healthy ? "ok" : "bad"}`}>{pool.status.toLowerCase()}</span>
              </div>
              <span className="map-cap">
                {bytes(pool.free)} free of {bytes(pool.size)} · {pct.toFixed(0)}% used
              </span>
            </div>
            <div className={`fat-bar ${pct >= 90 ? "bad" : pct >= 75 ? "warn" : ""}`}>
              <i style={{ width: `${Math.max(2, Math.min(100, pct))}%` }} />
            </div>

            {!pool.healthy && (
              <div className="degraded-banner">
                <div>
                  <b>This pool is {pool.status.toLowerCase()}</b>
                  <span>Replacing it is a guided, three-step job.</span>
                </div>
                <button className="btn primary" onClick={() => setReplacingIn(pool.name)}>
                  Guide me through replacing it
                </button>
              </div>
            )}

            <div className="vdevs">
              {pool.vdevs.map((v, i) => (
                <VdevGroup
                  key={i}
                  label={v.type.toLowerCase()}
                  hint={explainVdev(v.type, v.disks.length)}
                  disks={v.disks.map((d) => ({ ...byName.get(d.disk), name: d.disk, status: d.status }))}
                  onPick={setInspecting}
                  known={known}
                />
              ))}
              {!!pool.cache.length && (
                <VdevGroup
                  label="cache"
                  hint="Read cache. Losing it costs speed, never data."
                  disks={pool.cache.map((n) => ({ ...byName.get(n), name: n }))}
                  onPick={setInspecting}
                  known={known}
                />
              )}
              {!!pool.log.length && (
                <VdevGroup
                  label="log"
                  hint="Write log for synchronous writes."
                  disks={pool.log.map((n) => ({ ...byName.get(n), name: n }))}
                  onPick={setInspecting}
                  known={known}
                />
              )}
              {!!pool.spare.length && (
                <VdevGroup
                  label="spare"
                  hint="Idle, ready to take over from a failed drive."
                  disks={pool.spare.map((n) => ({ ...byName.get(n), name: n }))}
                  onPick={setInspecting}
                  known={known}
                />
              )}
              {!pool.vdevs.length && <Empty>The NAS did not report a layout for this pool.</Empty>}
            </div>
          </section>
        );
      })}

      {!!system.length && (
        <section className="map-pool">
          <div className="map-pool-head">
            <div>
              <h2>The server itself</h2>
            </div>
            <span className="map-cap">not part of your storage</span>
          </div>
          <div className="vdevs">
            <VdevGroup
              label="boot"
              hint="TrueNAS lives here. Your files do not."
              disks={system}
              onPick={setInspecting}
              known={known}
            />
          </div>
        </section>
      )}

      <section className="map-pool">
        <div className="map-pool-head">
          <div>
            <h2>Not in any pool</h2>
          </div>
          <span className="map-cap">{spare.length ? `${spare.length} free to use` : "none"}</span>
        </div>
        <div className="vdevs">
          {spare.length ? (
            <VdevGroup
              label="unused"
              hint="Available to build a new pool or extend an existing one."
              disks={spare}
              onPick={setInspecting}
              known={known}
            />
          ) : (
            <Empty>Every attached drive is in use.</Empty>
          )}
        </div>
      </section>

      <div className="map-legend">
        <span>
          <i className="swatch ok" /> healthy
        </span>
        <span>
          <i className="swatch warn" /> degraded
        </span>
        <span>
          <i className="swatch bad" /> faulted or missing
        </span>
        <span>
          <i className="swatch mute" /> unused
        </span>
      </div>

      {inspecting && <DiskHealthModal name={inspecting} onClose={() => setInspecting(null)} />}

      {replacingIn && <ReplaceDiskWizard pool={replacingIn} onClose={() => setReplacingIn(null)} onJob={addJob} />}

      {tray}
    </>
  );
}

/** What this vdev shape actually buys you, in one line. */
function explainVdev(type: string, members: number): string {
  const t = type.toUpperCase();
  if (t === "MIRROR")
    return `${members} copies of everything. Survives ${members - 1} drive${members === 2 ? "" : "s"} failing.`;
  if (t === "RAIDZ1") return "Survives one drive failing.";
  if (t === "RAIDZ2") return "Survives two drives failing.";
  if (t === "RAIDZ3") return "Survives three drives failing.";
  if (t === "DISK" || t === "STRIPE") return "No redundancy — if this drive dies the pool dies with it.";
  return "";
}

type Tile = Partial<Disk> & { name: string; status?: string | null };

function VdevGroup({
  label,
  hint,
  disks,
  onPick,
  known,
}: {
  label: string;
  hint: string;
  disks: Tile[];
  onPick: (name: string) => void;
  known: boolean;
}) {
  return (
    <div className="vdev">
      <div className="vdev-head">
        <span className="pill info">{label}</span>
        <span>{hint}</span>
      </div>
      <div className="drive-row">
        {disks.map((d) => (
          <DriveTile key={d.name} disk={d} onPick={onPick} known={known} />
        ))}
      </div>
    </div>
  );
}

function DriveTile({ disk, onPick, known }: { disk: Tile; onPick: (name: string) => void; known: boolean }) {
  // A drive listed in the pool layout but absent from disk.details is one the
  // NAS can no longer see — exactly the case worth shouting about. But only
  // once disk.details has actually answered.
  const pending = !known && disk.size === undefined;
  const missing = known && disk.size === undefined;
  /*
   * The verdict decides the colour, not the vdev status.
   *
   * Status alone calls a drive ONLINE while it is logging checksum errors or
   * running at 55°C, because neither is a state ZFS has a word for. This is the
   * same verdict the health dialog shows, computed by the same function, so a
   * drive cannot be green here and amber once it is opened.
   */
  const state = pending
    ? "mute"
    : missing
      ? "bad"
      : disk.health
        ? disk.health.level
        : disk.inUse === false
          ? "mute"
          : "ok";

  const temp = disk.tempC != null ? `${disk.tempC}°C` : null;
  // A hot spare waiting its turn is AVAIL, which is its healthy state.
  const status =
    disk.status && disk.status !== "ONLINE"
      ? disk.status === "AVAIL"
        ? "standing by"
        : disk.status.toLowerCase()
      : null;

  // The reasons behind the verdict, on the hover, so the colour never has to be
  // taken on trust.
  const title = [
    `${disk.model ?? ""} ${disk.serial ?? ""}`.trim(),
    ...(disk.health?.reasons ?? []),
    temp === null ? disk.tempNote : null,
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <button className={`drive ${state}`} onClick={() => onPick(disk.name)} title={title}>
      <span className="drive-top">
        <span className="drive-glyph">{disk.type === "SSD" ? "▪" : "◍"}</span>
        {!missing && !pending && <i className={`health-dot ${state}`} aria-hidden="true" />}
      </span>
      <span className="drive-name mono">{disk.name}</span>
      <span className="drive-size">{pending ? "…" : missing ? "missing" : bytes(disk.size)}</span>
      <span className="drive-foot">
        {pending ? (
          "details not loaded"
        ) : missing ? (
          "not detected"
        ) : (
          <>
            {/* A drive with no sensor says so. A blank space here reads as a
                broken page rather than as a drive that cannot answer. */}
            <span className={temp ? "" : "faint"}>{temp ?? "no temp"}</span>
            {status && <span className="drive-status"> · {status}</span>}
          </>
        )}
      </span>
    </button>
  );
}
