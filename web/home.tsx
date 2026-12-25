import { useState } from "react";
import { useIsAdmin } from "./role";
import { httpUrl } from "./c2-extras";
import { forecastLine, type PoolForecast } from "./confirm-extras";
import { bytes, duration, post, put, rate, useRealtime, useResource, when } from "./api";
import { Empty, ErrorBanner, Loading, Sparkline } from "./components";
import { describeSchedule, type Safety } from "./safety";
import { SetupNasWizard } from "./setup-nas";
import { Field, Input, JobProgress, Modal, Select, Toggle, useSubmit } from "./ui";

/* --------------------------------------------------------------------- data */

interface Overview {
  system: {
    version: string;
    hostname: string;
    uptime: number | string;
    cores: number;
    model: string;
    memoryBytes: number;
    loadavg: number[];
  };
  pools: Array<{
    name: string;
    status: string;
    healthy: boolean;
    size: number;
    allocated: number;
    free: number;
    scan: { function?: string; state?: string; percentage?: number } | null;
    vdevs: Array<{ type: string; disks: Array<{ disk: string; status?: string }> }>;
  }>;
  apps: { total: number; running: number; stopped: number; updatable: number };
  alerts: { total: number; critical: number; warning: number };
  disks: number;
}

interface App {
  name: string;
  title: string;
  state: string;
  icon: string | null;
  custom?: boolean;
  updatable: boolean;
  portals: Record<string, string>;
  /** Every published port, addressed — derived when TrueNAS gave no portal. */
  links?: Array<{ port: number; url: string }>;
}

interface Alert {
  uuid: string;
  level: string;
  text: string;
  at: number;
}

interface Names {
  server: string;
  pools: Record<string, { label?: string; icon?: string }>;
}

interface UpdateInfo {
  currentVersion: string;
  available: { status?: string; changes?: Array<{ new?: { version?: string } }>; error?: string } | null;
}

export type Go = (page: string, sub?: string) => void;

/* --------------------------------------------------------------------- page */

/**
 * The home screen.
 *
 * Written for whoever pays the electricity bill rather than for whoever
 * configured the pool: what is on the box, whether it is happy, and the three
 * things people actually come here to do. Every number underneath is the same
 * one the NAS reports — it is the framing that changes, not the data.
 */
export function HomePage({ go }: { go: Go }) {
  const { data, error, loading } = useResource<Overview>("/api/overview", 15_000);
  const { data: apps } = useResource<App[]>("/api/apps", 30_000);
  const { data: alerts } = useResource<Alert[]>("/api/alerts", 30_000);
  const { data: settings, reload: reloadSettings } = useResource<{ names: Names }>("/api/settings", 0);
  const { now, live, history } = useRealtime();

  const [renaming, setRenaming] = useState<string | "server" | null>(null);
  const [action, setAction] = useState<"share" | "scan" | "setup" | null>(null);
  const [jobs, setJobs] = useState<Array<{ id: number; label: string }>>([]);
  const admin = useIsAdmin();

  const names = settings?.names ?? { server: "", pools: {} };
  const serverName = names.server || data?.system.hostname || "My home server";

  // Boot pool excluded: it is the NAS's own root filesystem, it is never where
  // anyone's files are, and counting it makes the household total wrong.
  const pools = (data?.pools ?? []).filter((p) => p.name !== "boot-pool");
  // Where each pool is heading. Slow to change, so asked for rarely; and Home
  // is complete without it, so a failure here shows nothing at all.
  const { data: forecasts } = useResource<PoolForecast[]>("/api/storage/forecast", 600_000);
  const size = pools.reduce((s, p) => s + p.size, 0);
  const used = pools.reduce((s, p) => s + p.allocated, 0);
  const usedPct = size ? (used / size) * 100 : 0;
  const allHealthy = pools.every((p) => p.healthy);
  const critical = alerts?.filter((a) => ["CRITICAL", "ERROR", "ALERT", "EMERGENCY"].includes(a.level)) ?? [];
  /*
   * What the dot may claim. With nothing read yet `pools` is empty and "every
   * pool is healthy" is true of an empty list — which painted the server green
   * before it had answered, and kept it green while it could not be reached.
   */
  const state: "wait" | "down" | "ok" | "warn" | "bad" = !data
    ? error
      ? "down"
      : "wait"
    : critical.length
      ? "bad"
      : allHealthy
        ? "ok"
        : "warn";
  const stateWord = {
    wait: "Reading the server",
    down: "The server is not answering",
    ok: "Healthy",
    warn: "Needs attention",
    bad: "Has a problem",
  }[state];

  const cpu = now?.cpu?.cpu?.usage ?? 0;
  const mem = now?.memory;
  const memPct = mem
    ? ((mem.physical_memory_total - mem.physical_memory_available) / mem.physical_memory_total) * 100
    : 0;
  const nics = Object.values(now?.interfaces ?? {});
  const rx = nics.reduce((s, n) => s + n.received_bytes_rate, 0);
  const tx = nics.reduce((s, n) => s + n.sent_bytes_rate, 0);
  const diskRead = now?.disks?.read_bytes ?? 0;
  const diskWrite = now?.disks?.write_bytes ?? 0;
  // The live feed keeps its own last minute of processor, memory and network.
  // The drives' is kept here, a reading added as each one arrives.
  const [drives, setDrives] = useState<{ at: typeof now; line: number[] }>({ at: null, line: [] });
  if (now?.disks && drives.at !== now) setDrives({ at: now, line: [...drives.line.slice(-59), diskRead + diskWrite] });

  return (
    <>
      <div className="hero">
        <div className="hero-title">
          <span className={`hero-dot ${state}`} role="img" aria-label={stateWord} title={stateWord} />
          {admin ? (
            <button className="hero-name" onClick={() => setRenaming("server")} title="Give this server a name">
              {serverName}
            </button>
          ) : (
            <span className="hero-name">{serverName}</span>
          )}
          <span className={`pill ${live ? "ok" : "mute"}`}>
            <i className={`dot ${live ? "live" : ""}`} />
            {live ? "live" : "reconnecting"}
          </span>
        </div>
        <div className="hero-right">
          <div className="hero-stat">
            <b>{data ? `${usedPct.toFixed(0)}%` : "—"}</b>
            <span>{data ? `of ${bytes(size)} used` : "not read yet"}</span>
          </div>
        </div>
        <div className="hero-sub">
          {data ? (
            <>
              {critical.length
                ? `${critical.length} serious alert${critical.length === 1 ? "" : "s"}`
                : allHealthy
                  ? "Everything is healthy"
                  : "A pool needs attention"}{" "}
              ·{" "}
              <button className="inline-link" onClick={() => go("drives", "map")}>
                {data.disks} drives
              </button>{" "}
              · up {duration(data.system.uptime)} · TrueNAS {data.system.version}
            </>
          ) : error ? (
            "The server is not answering. What is shown below may be out of date."
          ) : (
            "Reading the server…"
          )}
        </div>
      </div>

      {error && <ErrorBanner>{error}</ErrorBanner>}

      {admin && <UpdateBanner onStarted={(id, label) => setJobs((j) => [...j, { id, label }])} />}

      {admin && (
        <Section title="What would you like to do?">
          <div className="launchers">
            <Launcher
              emoji="📁"
              title="Create a share"
              sub="Put a folder on the network"
              onClick={() => setAction("share")}
            />
            <Launcher
              emoji="🐳"
              title="Install an app"
              sub="Plex, Nextcloud, and the rest"
              onClick={() => go("apps", "catalog")}
            />
            <Launcher
              emoji="🧭"
              title="Set up this NAS"
              sub="Pool, folders, people, shares, protection"
              onClick={() => setAction("setup")}
            />
            <Launcher
              emoji="🛡️"
              title="Check the drives"
              sub="Verify every byte on a pool"
              onClick={() => setAction("scan")}
            />
          </div>
        </Section>
      )}

      <Section title="Your storage" hint="Click a pool to browse its files">
        {loading && !data ? (
          <Loading rows={2} />
        ) : pools.length ? (
          <div className="pool-cards">
            {pools.map((p) => (
              <PoolCard
                key={p.name}
                pool={p}
                nick={names.pools[p.name]}
                forecast={forecasts?.find((f) => f.pool === p.name)}
                onOpen={() => go("files")}
                onRename={admin ? () => setRenaming(p.name) : undefined}
              />
            ))}
          </div>
        ) : (
          <Empty>No pools yet. Build one under Drive array map → Pools.</Empty>
        )}
      </Section>

      <Section title="How the server is feeling">
        <div className="health-cards">
          <HealthCard
            label="Processor"
            metric="cpu"
            value={`${cpu.toFixed(0)}%`}
            verdict={cpuVerdict(cpu)}
            points={history.cpu}
            color="var(--accent)"
            foot={data ? `${data.system.cores} cores` : ""}
          />
          <HealthCard
            label="Memory"
            metric="memory"
            value={`${memPct.toFixed(0)}%`}
            verdict={memVerdict(memPct, mem?.arc_size ?? 0, mem?.physical_memory_total ?? 1)}
            points={history.mem}
            color="var(--ok)"
            foot={mem ? `${bytes(mem.arc_size)} of it is file cache` : ""}
          />
          <HealthCard
            label="Network"
            metric="network"
            unit="rate"
            value={`↓ ${rate(rx)} · ↑ ${rate(tx)}`}
            verdict={rx + tx > 1024 ** 2 ? "Moving data right now." : "Quiet."}
            points={history.rx}
            color="#8b7bf5"
            foot="received ↓ and sent ↑, all interfaces"
          />
          <HealthCard
            label="Drives"
            metric="disk"
            unit="rate"
            marks={["read", "written"]}
            value={`${rate(diskRead)} read · ${rate(diskWrite)} written`}
            verdict={diskRead + diskWrite > 1024 ** 2 ? "Reading or writing right now." : "Quiet."}
            points={drives.line}
            color="var(--warn)"
            foot="read and written, all drives"
          />
        </div>
      </Section>

      <SafetyCard go={go} />

      <Section
        title="Your apps"
        hint={apps ? `${apps.filter((a) => a.state === "RUNNING").length} of ${apps.length} running` : undefined}
      >
        {apps ? (
          <div className="app-tiles">
            {apps.map((a) => (
              <AppTile key={a.name} app={a} />
            ))}
            {admin && (
              <button className="app-tile add" onClick={() => go("apps", "catalog")}>
                <span className="tile-icon">＋</span>
                <span className="tile-name">Install an app</span>
              </button>
            )}
          </div>
        ) : (
          <Loading rows={2} />
        )}
      </Section>

      {!!alerts?.length && (
        <Section title="Worth a look" hint={`${alerts.length} from the NAS`} onMore={() => go("advanced", "alerts")}>
          <div className="notice-list">
            {[...alerts]
              .sort((a, b) => Number(critical.includes(b)) - Number(critical.includes(a)) || b.at - a.at)
              .slice(0, 6)
              .map((a) => (
                <div key={a.uuid} className={`notice ${critical.includes(a) ? "bad" : ""}`}>
                  <span aria-hidden="true">{critical.includes(a) ? "🔴" : "🟡"}</span>
                  <div>
                    <div>
                      <span className="sr-only">{critical.includes(a) ? "Serious: " : "Warning: "}</span>
                      {a.text}
                    </div>
                    <div className="stat-foot">{when(a.at)}</div>
                  </div>
                </div>
              ))}
          </div>
        </Section>
      )}

      {renaming && (
        <RenameThing
          what={renaming}
          current={renaming === "server" ? { label: names.server } : (names.pools[renaming] ?? {})}
          onClose={() => setRenaming(null)}
          onSaved={() => {
            setRenaming(null);
            void reloadSettings();
          }}
        />
      )}

      {action === "share" && <CreateShare onClose={() => setAction(null)} />}
      {action === "setup" && <SetupNasWizard onClose={() => setAction(null)} onDone={() => window.location.reload()} />}
      {action === "scan" && (
        <RunScan
          pools={pools.map((p) => ({ name: p.name, label: names.pools[p.name]?.label }))}
          onClose={() => setAction(null)}
          onStarted={(id, label) => {
            setAction(null);
            setJobs((j) => [...j, { id, label }]);
          }}
        />
      )}

      {!!jobs.length && (
        <div className="job-tray">
          {jobs.map((j) => (
            <JobProgress
              key={j.id}
              jobId={j.id}
              label={j.label}
              // A finished job clears itself; a failed one stays until read.
              onDone={(done) =>
                done.state === "SUCCESS" && setTimeout(() => setJobs((all) => all.filter((x) => x.id !== j.id)), 8000)
              }
              onDismiss={() => setJobs((all) => all.filter((x) => x.id !== j.id))}
            />
          ))}
        </div>
      )}
    </>
  );
}

/* ------------------------------------------------------------------- pieces */

function Section({
  title,
  hint,
  onMore,
  children,
}: {
  title: string;
  hint?: string;
  onMore?: () => void;
  children: React.ReactNode;
}) {
  return (
    <section className="home-section">
      <div className="home-section-head">
        <h2>{title}</h2>
        {hint && <span>{hint}</span>}
        {onMore && (
          <button className="link-btn inline" onClick={onMore}>
            Manage
          </button>
        )}
      </div>
      {children}
    </section>
  );
}

function Launcher({ emoji, title, sub, onClick }: { emoji: string; title: string; sub: string; onClick: () => void }) {
  return (
    <button className="launcher" onClick={onClick}>
      <span className="launcher-emoji">{emoji}</span>
      <span>
        <b>{title}</b>
        <small>{sub}</small>
      </span>
    </button>
  );
}

const POOL_EMOJI = ["💾", "🎬", "📸", "🏦", "📦", "🗄️", "🎵", "🧾", "🖥️", "🧪"];

function PoolCard({
  pool,
  nick,
  forecast,
  onOpen,
  onRename,
}: {
  pool: Overview["pools"][number];
  forecast?: PoolForecast;
  nick?: { label?: string; icon?: string };
  onOpen: () => void;
  onRename?: () => void;
}) {
  const pct = pool.size ? (pool.allocated / pool.size) * 100 : 0;
  const state = pct >= 90 ? "bad" : pct >= 75 ? "warn" : "";
  const disks = pool.vdevs.reduce((n, v) => n + v.disks.length, 0);
  const scanning = pool.scan?.state === "SCANNING";

  return (
    <div className={`pool-card ${pool.healthy ? "" : "unhealthy"}`}>
      <button className="pool-open" onClick={onOpen}>
        <div className="pool-top">
          <span className="pool-emoji">{nick?.icon ?? "💾"}</span>
          <div style={{ minWidth: 0 }}>
            <div className="pool-label">{nick?.label ?? pool.name}</div>
            <div className="pool-sub">
              {nick?.label ? `${pool.name} · ` : ""}
              {disks} drive{disks === 1 ? "" : "s"}
              {pool.healthy ? "" : ` · ⚠ ${pool.status.toLowerCase()}`}
            </div>
          </div>
        </div>

        <div className={`fat-bar ${state}`}>
          <i style={{ width: `${Math.max(2, Math.min(100, pct))}%` }} />
        </div>

        <div className="pool-foot">
          <b>{bytes(pool.free)} free</b>
          <span>
            {pct.toFixed(0)}% used of {bytes(pool.size)}
          </span>
        </div>

        {/* Only when there is a date to plan around: "not enough history yet"
            belongs on the Pools page, not on every card of the first screen. */}
        {forecast?.state === "growing" && forecastLine(forecast) && (
          <div className="pool-scan">{forecastLine(forecast)}</div>
        )}

        {scanning && (
          <div className="pool-scan">Checking the drives — {(pool.scan?.percentage ?? 0).toFixed(0)}% through</div>
        )}
      </button>
      {onRename && (
        <button
          className="pool-rename"
          onClick={onRename}
          title="Rename this pool for the household"
          aria-label={`Rename ${nick?.label ?? pool.name}`}
        >
          ✎
        </button>
      )}
    </div>
  );
}

const cpuVerdict = (pct: number): string =>
  pct < 20 ? "Idling." : pct < 60 ? "Comfortable." : pct < 85 ? "Working hard." : "Flat out.";

/**
 * ZFS deliberately fills memory with cache and hands it back on demand, so a
 * high number here is the file cache doing its job — the reading that panics
 * people on every other machine they own.
 */
const memVerdict = (pct: number, arc: number, total: number): string => {
  const cacheShare = total ? arc / total : 0;
  if (cacheShare > 0.25) return "Mostly file cache, which is exactly right.";
  return pct > 90 ? "Genuinely full." : "Plenty spare.";
};

interface History {
  series: string[];
  points: Array<{ t: number; v: number[] }>;
  summary: { min: number; max: number; mean: number; from: number; to: number } | null;
}

/**
 * One live figure, with the option of seeing the last day instead.
 *
 * The live line answers "what is it doing now", which is no use for something
 * that went wrong while everybody was asleep. Switching to 24 hours reads the
 * history TrueNAS already keeps, so a container that leaked memory overnight
 * shows up as a shape rather than having to be caught in the act.
 */
function HealthCard({
  label,
  metric,
  value,
  verdict,
  points,
  color,
  foot,
  unit,
  marks,
}: {
  label: string;
  metric: string;
  value: string;
  verdict: string;
  points: number[];
  color: string;
  foot: string;
  unit?: string;
  /** What the two directions of a rate are called, where arrows would not say. */
  marks?: [string, string];
}) {
  const [range, setRange] = useState<"live" | "day">("live");
  // Only fetched once the toggle is used: three history calls on every home
  // screen load would be three seconds of NAS work nobody asked for.
  const { data, loading } = useResource<History>(range === "day" ? `/api/history?metric=${metric}&unit=DAY` : "", 0);

  const historic = (data?.points ?? []).map((p) => p.v[0] ?? 0);
  const summary = data?.summary;
  /*
   * A rate's history has two series: received and sent, or read and written. The summary the
   * server sends is taken over both at once, so its "average" was the mean of
   * two different things and its range ran from the quieter direction's low to
   * the busier one's high. Each direction is worked out by itself here.
   */
  const two = unit === "rate" && (data?.series.length ?? 0) > 1;
  const stat = (i: number) => {
    const vals = (data?.points ?? []).map((p) => p.v[i] ?? 0);
    if (!vals.length) return null;
    return { mean: vals.reduce((a, b) => a + b, 0) / vals.length, max: Math.max(...vals) };
  };
  const down = two ? stat(0) : null;
  const up = two ? stat(1) : null;

  return (
    <div className="health-card">
      <div className="health-card-top">
        <span>{label}</span>
        <b>
          {range === "live"
            ? value
            : down && up
              ? marks
                ? `${fmt(down.mean, unit)} ${marks[0]} · ${fmt(up.mean, unit)} ${marks[1]} avg`
                : `↓ ${fmt(down.mean, unit)} · ↑ ${fmt(up.mean, unit)} avg`
              : summary
                ? `${fmt(summary.mean, unit)} avg`
                : "…"}
        </b>
      </div>

      {range === "live" ? (
        <Sparkline points={points} max={unit === "rate" ? undefined : 100} color={color} />
      ) : loading && !data ? (
        <div className="spark-placeholder">reading the last day…</div>
      ) : historic.length ? (
        <Sparkline points={historic} max={unit === "rate" ? undefined : 100} color={color} />
      ) : (
        <div className="spark-placeholder">no history kept for this yet</div>
      )}

      <div className="health-verdict">
        {range === "live"
          ? verdict
          : down && up
            ? `Peaked at ${fmt(down.max, unit)} ${marks?.[0] ?? "received"} and ${fmt(up.max, unit)} ${marks?.[1] ?? "sent"}.`
            : summary
              ? `Between ${fmt(summary.min, unit)} and ${fmt(summary.max, unit)} over the day.`
              : "Nothing recorded."}
      </div>

      <div className="card-foot-row">
        <span className="stat-foot">
          {range === "live" ? foot : two ? `last 24 hours · line shows ${marks?.[0] ?? "received"}` : "last 24 hours"}
        </span>
        <button className="range-toggle" onClick={() => setRange(range === "live" ? "day" : "live")}>
          {range === "live" ? "24 hours" : "Live"}
        </button>
      </div>
    </div>
  );
}

/** Percentages to one place; throughput back to human units. */
const fmt = (n: number, unit?: string): string => (unit === "rate" ? rate(n * 1024) : `${n.toFixed(0)}%`);

/**
 * A stable colour for an app with no logo.
 *
 * Hashed from the name rather than the index, so adding an app does not
 * recolour the ones next to it. Kept dark and desaturated: these sit behind a
 * white letter in every theme, and a bright tile shouts louder than an app
 * deserves to.
 */
function tint(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return `hsl(${h} 42% 34%)`;
}

function AppTile({ app }: { app: App }) {
  /*
   * The portal TrueNAS published, or the first port the app actually listens
   * on. A compose app has no portal and never will, so without the fallback
   * every custom app on this page was a tile that did nothing when clicked.
   * The title says where it goes, because for a database it goes nowhere
   * useful and a tooltip is a cheaper way to find that out than a dead tab.
   */
  // Only http and https: a portal is text the NAS handed over, and a
  // `javascript:` address in an href runs in this console's origin.
  const portal = [...Object.values(app.portals ?? {}), ...(app.links ?? []).map((l) => l.url)]
    .map(httpUrl)
    .find((u): u is string => !!u);
  const running = app.state === "RUNNING";
  const [broken, setBroken] = useState(false);

  const body = (
    <>
      <span
        className="tile-icon"
        // A custom app has no logo to show, so it gets a letter — and a colour
        // of its own, because fifteen grey letters are only marginally easier
        // to tell apart than fifteen identical ones. Derived from the name, so
        // an app keeps its colour between visits and between machines.
        style={app.icon && !broken ? undefined : { background: tint(app.name) }}
      >
        {app.icon && !broken ? (
          <img src={app.icon} alt="" loading="lazy" onError={() => setBroken(true)} />
        ) : (
          app.title.slice(0, 1).toUpperCase()
        )}
        <i className={`tile-dot ${running ? "on" : ""}`} title={app.state.toLowerCase()} />
      </span>
      <span className="tile-name">{app.title}</span>
      {app.updatable && <span className="tile-badge">update</span>}
    </>
  );

  // An app with a web interface is something to open; one without is only
  // something to look at, so it does not pretend to be a link.
  return portal && running ? (
    <a className="app-tile" href={portal} target="_blank" rel="noreferrer" title={`Open ${portal}`}>
      {body}
    </a>
  ) : (
    <div className="app-tile" title={running ? "No web interface" : `${app.title} is ${app.state.toLowerCase()}`}>
      {body}
    </div>
  );
}

/* ------------------------------------------------------------------ updates */

function UpdateBanner({ onStarted }: { onStarted: (jobId: number, label: string) => void }) {
  const { data } = useResource<UpdateInfo>("/api/update", 0);
  const [asking, setAsking] = useState(false);

  const version = data?.available?.changes?.[0]?.new?.version;
  if (data?.available?.status !== "AVAILABLE" || !version) return null;

  return (
    <>
      <div className="update-banner">
        <div>
          <b>A new version of TrueNAS is ready</b>
          <span>
            {data.currentVersion} → {version}
          </span>
        </div>
        <button className="btn primary big" onClick={() => setAsking(true)}>
          Update the server now
        </button>
      </div>
      {asking && <ConfirmUpdate version={version} onClose={() => setAsking(false)} onStarted={onStarted} />}
    </>
  );
}

function ConfirmUpdate({
  version,
  onClose,
  onStarted,
}: {
  version: string;
  onClose: () => void;
  onStarted: (jobId: number, label: string) => void;
}) {
  const { busy, error, submit } = useSubmit(async () => {
    // Download first and apply second, because the download is the long part
    // and a failure there should not have touched the running system.
    const dl = await post<{ jobId: number }>("/api/update/download");
    onStarted(dl.jobId, `Downloading ${version}`);
    onClose();
  });

  return (
    <Modal
      title={`Update to ${version}`}
      subtitle="Downloaded first, installed second."
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Not now
          </button>
          <button className="btn primary" disabled={busy} onClick={() => void submit(undefined as void)}>
            {busy ? "Starting…" : "Start the download"}
          </button>
        </>
      }
    >
      <p className="modal-text">
        The download runs in the background and changes nothing while it does. When it finishes, install it from
        Settings → Updates. That is where you choose whether the server reboots straight away; until it has rebooted it
        keeps running the version it runs now.
      </p>
      {error && (
        <div className="error-banner" style={{ marginTop: 14, marginBottom: 0 }}>
          {error}
        </div>
      )}
    </Modal>
  );
}

/* ------------------------------------------------------------------ renaming */

function RenameThing({
  what,
  current,
  onClose,
  onSaved,
}: {
  what: string;
  current: { label?: string; icon?: string };
  onClose: () => void;
  onSaved: () => void;
}) {
  const [label, setLabel] = useState(current.label ?? "");
  const [icon, setIcon] = useState(current.icon ?? "💾");
  const isServer = what === "server";

  const { busy, error, submit } = useSubmit(async () => {
    await put(
      "/api/settings",
      isServer ? { names: { server: label } } : { names: { pools: { [what]: { label, icon } } } },
    );
    onSaved();
  });

  return (
    <Modal
      title={isServer ? "Name this server" : `Rename ${what}`}
      subtitle="Only here. The NAS keeps its real name, and so does the pool."
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy} onClick={() => void submit(undefined as void)}>
            {busy ? "Saving…" : "Save"}
          </button>
        </>
      }
    >
      <Field
        label={isServer ? "Name" : "What you call it"}
        hint={isServer ? "" : "Leave empty to go back to the pool's real name."}
      >
        <Input
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder={isServer ? "My home server" : "Main media pool"}
          autoFocus
        />
      </Field>

      {!isServer && (
        <Field label="Icon">
          <div className="emoji-row">
            {POOL_EMOJI.map((e) => (
              <button key={e} className={`emoji ${icon === e ? "on" : ""}`} onClick={() => setIcon(e)}>
                {e}
              </button>
            ))}
          </div>
        </Field>
      )}

      {error && (
        <div className="error-banner" style={{ marginTop: 14, marginBottom: 0 }}>
          {error}
        </div>
      )}
    </Modal>
  );
}

/* -------------------------------------------------------------- quick actions */

function CreateShare({ onClose }: { onClose: () => void }) {
  const { data: datasets } = useResource<Array<{ id: string; mountpoint: string; type: string }>>("/api/datasets", 0);
  const usable = (datasets ?? []).filter((d) => d.type !== "VOLUME" && d.mountpoint);
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  const chosen = path || usable[0]?.mountpoint || "";

  const { busy, error, submit } = useSubmit(async () => {
    const r = await post<{ startedService: boolean }>("/api/shares/smb", {
      name: name || chosen.split("/").pop(),
      path: chosen,
      readOnly,
    });
    setDone(r.startedService ? "Share created, and Windows file sharing was switched on for you." : "Share created.");
  });

  return (
    <Modal
      title="Share a folder on the network"
      subtitle="Windows, macOS and Linux all see it as a normal network folder."
      onClose={onClose}
      busy={busy}
      footer={
        done ? (
          <button className="btn primary" onClick={onClose}>
            Done
          </button>
        ) : (
          <>
            <button className="btn" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button className="btn primary" disabled={busy || !chosen} onClick={() => void submit(undefined as void)}>
              {busy ? "Creating…" : "Create the share"}
            </button>
          </>
        )
      }
    >
      {done ? (
        <>
          <p className="modal-text">{done}</p>
          <p className="modal-text">
            On Windows it is{" "}
            <strong className="mono">
              \\{location.hostname}\{name || chosen.split("/").pop()}
            </strong>
            ; on a Mac, Go → Connect to Server.
          </p>
        </>
      ) : (
        <>
          <Field label="Folder" hint="Only datasets can be shared — each one is its own filesystem.">
            <Select value={chosen} onChange={(e) => setPath(e.target.value)}>
              {usable.map((d) => (
                <option key={d.id} value={d.mountpoint}>
                  {d.id}
                </option>
              ))}
            </Select>
          </Field>

          <Field label="Name on the network" hint="What it will be called when someone browses to this server.">
            <Input
              value={name}
              placeholder={chosen.split("/").pop() ?? ""}
              onChange={(e) => setName(e.target.value.replace(/[^A-Za-z0-9 _-]/g, ""))}
            />
          </Field>

          <Toggle
            checked={readOnly}
            onChange={setReadOnly}
            label="Read-only — people can look but not change anything"
          />

          <p className="modal-text" style={{ marginTop: 12 }}>
            Who can open it is decided by the accounts on this server. Add people under Household accounts.
          </p>

          {error && (
            <div className="error-banner" style={{ marginTop: 14, marginBottom: 0 }}>
              {error}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

function RunScan({
  pools,
  onClose,
  onStarted,
}: {
  pools: Array<{ name: string; label?: string }>;
  onClose: () => void;
  onStarted: (jobId: number, label: string) => void;
}) {
  // Opened before the overview has loaded there is no first pool to default
  // to yet; the choice follows the list once it arrives.
  const [picked, setPool] = useState("");
  const pool = picked || pools[0]?.name || "";

  const { busy, error, submit } = useSubmit(async () => {
    const { jobId } = await post<{ jobId: number }>(`/api/pools/${encodeURIComponent(pool)}/scrub`);
    onStarted(jobId, `Checking ${pools.find((p) => p.name === pool)?.label ?? pool}`);
  });

  return (
    <Modal
      title="Check the drives"
      subtitle="ZFS reads every byte it stored and repairs anything that came back wrong."
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !pool} onClick={() => void submit(undefined as void)}>
            {busy ? "Starting…" : "Start the check"}
          </button>
        </>
      }
    >
      <Field label="Which pool">
        <Select value={pool} onChange={(e) => setPool(e.target.value)}>
          {pools.map((p) => (
            <option key={p.name} value={p.name}>
              {p.label ? `${p.label} (${p.name})` : p.name}
            </option>
          ))}
        </Select>
      </Field>
      <p className="modal-text" style={{ marginTop: 12 }}>
        It runs in the background and is safe to leave. On a full pool of spinning disks it takes hours and everything
        else on the server will feel slower while it does. Once a month is plenty.
      </p>
      {error && (
        <div className="error-banner" style={{ marginTop: 14, marginBottom: 0 }}>
          {error}
        </div>
      )}
    </Modal>
  );
}

/**
 * Your data is safe because… — or is not, and here is why.
 *
 * The one card on Home that says whether the reason the NAS was bought is
 * being served: snapshots taken, pools scrubbed, drives tested, a copy
 * somewhere else. Each line is a fact with a date, not a green tick.
 */
function SafetyCard({ go }: { go: Go }) {
  const { data } = useResource<Safety>("/api/safety", 60_000);
  // One reading of the clock per mount: the verdicts are in days.
  const [now] = useState(() => Date.now());
  if (!data) return null;
  const lines: Array<{ ok: boolean; text: string }> = [];
  lines.push(
    data.snapshotTasks
      ? {
          ok: true,
          text: `Snapshots are taken on ${data.snapshotTasks} schedule${data.snapshotTasks === 1 ? "" : "s"}.`,
        }
      : { ok: false, text: "No snapshot schedule. A deleted file is gone for good." },
  );
  for (const p of data.pools) {
    const sched = data.scrubs.find((s) => s.pool === p.name && s.enabled);
    const stale = !p.lastScrub || now - p.lastScrub > 45 * 86_400_000;
    lines.push({
      ok: !stale && !p.scrubErrors,
      text: `${p.name} was ${p.lastScrub ? `scrubbed ${when(p.lastScrub)}` : "never scrubbed"}${p.scrubErrors ? ` and found ${p.scrubErrors} errors` : ""}${sched ? `; next ${describeSchedule(sched.schedule)}` : "; no scrub is scheduled"}.`,
    });
  }
  lines.push(
    data.smartTests.length
      ? {
          ok: true,
          text: `Drives test themselves ${data.smartTests.map((t) => describeSchedule(t.schedule)).join(" and ")}.`,
        }
      : { ok: false, text: "Drives never test themselves. A failing drive is found when it fails." },
  );
  const copies = [...data.cloud, ...data.replication];
  lines.push(
    copies.length
      ? {
          ok: copies.some((c) => c.lastAt && now - c.lastAt < 3 * 86_400_000),
          text: `${copies.length} cop${copies.length === 1 ? "y" : "ies"} elsewhere; the newest ran ${when(Math.max(...copies.map((c) => c.lastAt ?? 0)) || null)}.`,
        }
      : { ok: false, text: "Nothing is copied off this NAS. One fire is all the data." },
  );
  if (data.encrypted.length) {
    const locked = data.encrypted.filter((d) => d.locked).length;
    lines.push({
      ok: true,
      text: `${data.encrypted.length} encrypted folder${data.encrypted.length === 1 ? "" : "s"}, ${locked} locked.`,
    });
  }
  return (
    <Section
      title="Is your data safe?"
      hint={`${lines.filter((l) => l.ok).length} of ${lines.length} in place`}
      onMore={() => go("safety")}
    >
      <div className="notice-list">
        {lines.map((l, i) => (
          <div key={i} className={`notice ${l.ok ? "" : "bad"}`}>
            <span aria-hidden="true">{l.ok ? "✅" : "⚠️"}</span>
            <div>
              <span className="sr-only">{l.ok ? "In place: " : "Missing: "}</span>
              {l.text}
            </div>
          </div>
        ))}
      </div>
    </Section>
  );
}
