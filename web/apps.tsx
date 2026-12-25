import { useState } from "react";
import { del, post, put, useResource } from "./api";
import { Empty, ErrorBanner, Icons, Loading, Pill } from "./components";
import { AppDetailsModal } from "./app-details";
import { DangerConfirm, JobProgress } from "./ui";
import { AskFirst, httpUrl, trackJob, untrackJob, useTrackedJobs } from "./c2-extras";
import { AppConfigModal } from "./app-config";
import { AppConsoleModal } from "./app-console";

/* -------------------------------------------------------------------- apps */

interface App {
  name: string;
  state: string;
  version: string;
  updatable: boolean;
  title: string;
  train?: string;
  icon: string | null;
  containers: number;
  ports: number[];
  /** Every published port, addressed — derived when TrueNAS gave no portal. */
  links: Array<{ port: number; url: string }>;
  portals: Record<string, string>;
}

/** The app's own web interface, if it published one. */
const portalOf = (a: App): string | undefined =>
  Object.values(a.portals ?? {})
    .map(httpUrl)
    .find(Boolean);

/**
 * A stable colour for an app with no logo. Hashed from the name, so adding an
 * app does not recolour the ones next to it.
 */
function tint(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return `hsl(${h} 42% 34%)`;
}

/**
 * The logo, or a letter.
 *
 * The home page has always degraded to a letter when an icon fails to load;
 * this card did not, so a dead icon url left an empty square here and a
 * perfectly readable tile there for the same app.
 */
function AppIcon({ app }: { app: App }) {
  const [broken, setBroken] = useState(false);
  const shown = app.icon && !broken;
  return (
    <div className="app-icon" style={shown ? undefined : { background: tint(app.name) }}>
      {shown ? (
        <img src={app.icon!} alt="" loading="lazy" onError={() => setBroken(true)} />
      ) : (
        app.title.slice(0, 1).toUpperCase()
      )}
    </div>
  );
}

/**
 * A fresh NAS has no pool chosen for apps, and every install fails until one
 * is. Shown only then; choosing takes the NAS about a minute.
 */
function AppsPoolNotice() {
  const { data, reload } = useResource<{ pool: string | null; pools: string[] }>("/api/apps/pool", 60_000);
  const [pool, setPool] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (!data || data.pool) return null;
  const chosen = pool || data.pools[0] || "";
  async function choose() {
    setBusy(true);
    setProblem(null);
    try {
      await put("/api/apps/pool", { pool: chosen });
      // The NAS sets Docker up in the background; look again until it has.
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 4000));
        reload();
      }
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="card" style={{ padding: 16, marginBottom: 16 }}>
      <strong>Apps need somewhere to live</strong>
      <div className="page-sub" style={{ margin: "4px 0 10px" }}>
        {data.pools.length
          ? "No pool has been chosen for apps yet, so nothing can be installed. Pick the pool apps should keep their data on."
          : "Apps keep their data on a pool, and this server has none yet. Create a pool first."}
      </div>
      {problem && <ErrorBanner>{problem}</ErrorBanner>}
      {data.pools.length > 0 && (
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <select value={chosen} onChange={(e) => setPool(e.target.value)} disabled={busy} aria-label="Pool for apps">
            {data.pools.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
          <button className="btn primary" disabled={busy} onClick={() => void choose()}>
            {busy ? "Setting up…" : `Use ${chosen} for apps`}
          </button>
        </div>
      )}
    </div>
  );
}

export function AppsPage({ admin = true }: { admin?: boolean }) {
  const { data, error, loading, reload } = useResource<App[]>("/api/apps", 10_000);
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<string | null>(null);
  const [removing, setRemoving] = useState<App | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [detailing, setDetailing] = useState<App | null>(null);
  const [consoleOf, setConsoleOf] = useState<{ app: string; mode: "logs" | "exec" } | null>(null);
  const [upgrading, setUpgrading] = useState<App | null>(null);
  // Shared with the catalog, so an install started there is still followed here.
  const jobs = useTrackedJobs();
  // Which app each running job belongs to, so its buttons stay busy until the
  // NAS says the job ended rather than for a second and a half.
  const [working, setWorking] = useState<Record<number, string>>({});

  async function act(name: string, action: "start" | "stop" | "restart") {
    if (busy[name]) return;
    setBusy((b) => ({ ...b, [name]: action }));
    setFailed(null);
    const release = () => setBusy((b) => ({ ...b, [name]: "" }));
    try {
      const { jobId } = await post<{ jobId: number | null }>(`/api/apps/${encodeURIComponent(name)}/${action}`);
      if (typeof jobId === "number") {
        const label = `${action === "stop" ? "Stopping" : action === "start" ? "Starting" : "Restarting"} ${name}`;
        trackJob(jobId, label);
        setWorking((w) => ({ ...w, [jobId]: name }));
        return;
      }
      // An older NAS answers once it is done; there is no job to follow.
      await reload();
      release();
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
      release();
    }
  }

  const apps = [...(data ?? [])].sort(
    (a, b) => Number(b.state === "RUNNING") - Number(a.state === "RUNNING") || a.name.localeCompare(b.name),
  );

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Apps</h1>
          <div className="page-sub">
            {data
              ? `${data.filter((a) => a.state === "RUNNING").length} running · ${data.filter((a) => a.updatable).length} with updates`
              : " "}
          </div>
        </div>
        <button className="link-btn" onClick={() => void reload()}>
          Refresh
        </button>
      </div>

      {error && <ErrorBanner>{error}</ErrorBanner>}
      {admin && <AppsPoolNotice />}
      {failed && <ErrorBanner>{failed}</ErrorBanner>}
      {loading && !data && <Loading rows={4} />}

      <div className="grid cards">
        {apps.map((a) => {
          const running = a.state === "RUNNING";
          const isBusy = !!busy[a.name];
          return (
            <div
              key={a.name}
              className="app-card"
              /* The card carries a name, a version and a state. Double-click
                 for the rest — what the app is, who publishes it, where its
                 source lives. */
              onDoubleClick={() => setDetailing(a)}
              title="Double-click for details"
            >
              <div className="app-top">
                <AppIcon app={a} />
                <div style={{ minWidth: 0 }}>
                  <div className="app-name">{a.name}</div>
                  <div className="app-meta">
                    {a.version}
                    {a.containers ? ` · ${a.containers} container${a.containers > 1 ? "s" : ""}` : ""}
                  </div>
                </div>
                <span style={{ marginLeft: "auto" }}>
                  <Pill state={a.state} />
                </span>
              </div>

              {(a.updatable || a.ports.length > 0) && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                  {a.updatable &&
                    (admin ? (
                      <button className="pill warn" style={{ cursor: "pointer" }} onClick={() => setUpgrading(a)}>
                        update available — install
                      </button>
                    ) : (
                      <span className="pill warn">update available</span>
                    ))}
                  {/* A port you can open. Deliberately still a chip and not a
                      button labelled Open: several of these are databases, and
                      a chip promises far less about what is behind it. */}
                  {a.links.slice(0, 4).map((l) => (
                    <a
                      key={l.port}
                      className="pill mute mono port-link"
                      href={l.url}
                      target="_blank"
                      rel="noreferrer"
                      title={`Open ${l.url}`}
                    >
                      :{l.port}
                    </a>
                  ))}
                  {!a.links.length &&
                    a.ports.slice(0, 4).map((p) => (
                      <span key={p} className="pill mute mono">
                        :{p}
                      </span>
                    ))}
                </div>
              )}

              {/*
               * Only the actions that apply.
               *
               * This was seven controls in a row that could not wrap, so they
               * overlapped each other and the ones underneath could not be
               * clicked. Start and Stop are mutually exclusive — one of them
               * was always present only to be greyed out — and Restart means
               * nothing for an app that is not running, so each card now
               * carries at most five.
               */}
              <div className="app-actions">
                {portalOf(a) && running && (
                  <a className="btn primary" href={portalOf(a)} target="_blank" rel="noreferrer">
                    Open
                  </a>
                )}
                <button className="btn" onClick={() => setDetailing(a)}>
                  Details
                </button>
                {admin && (
                  <button className="btn" onClick={() => setEditing(a.name)}>
                    Settings
                  </button>
                )}
                {admin && running && (
                  <>
                    <button className="btn" onClick={() => setConsoleOf({ app: a.name, mode: "logs" })}>
                      Logs
                    </button>
                    <button className="btn" onClick={() => setConsoleOf({ app: a.name, mode: "exec" })}>
                      Shell
                    </button>
                  </>
                )}
                {!admin ? null : running ? (
                  <>
                    <button className="btn" disabled={isBusy} onClick={() => void act(a.name, "restart")}>
                      {busy[a.name] === "restart" ? "Restarting…" : "Restart"}
                    </button>
                    <button className="btn danger" disabled={isBusy} onClick={() => void act(a.name, "stop")}>
                      {busy[a.name] === "stop" ? "Stopping…" : "Stop"}
                    </button>
                  </>
                ) : (
                  <button className="btn" disabled={isBusy} onClick={() => void act(a.name, "start")}>
                    {busy[a.name] === "start" ? "Starting…" : "Start"}
                  </button>
                )}
                {admin && (
                  <button
                    className="btn danger app-remove"
                    title={`Delete ${a.name}`}
                    aria-label={`Delete ${a.name}`}
                    onClick={() => setRemoving(a)}
                  >
                    ✕
                  </button>
                )}
              </div>
            </div>
          );
        })}
        {!loading && !apps.length && <Empty>No apps are installed.</Empty>}
      </div>

      {detailing && (
        <AppDetailsModal
          name={detailing.name}
          train={detailing.train}
          local={{
            state: detailing.state,
            version: detailing.version,
            containers: detailing.containers,
            ports: detailing.ports,
            links: detailing.links,
            updatable: detailing.updatable,
          }}
          onClose={() => setDetailing(null)}
          footer={
            <>
              <button className="btn" onClick={() => setDetailing(null)}>
                Close
              </button>
              {portalOf(detailing) && detailing.state === "RUNNING" && (
                <a className="btn primary" href={portalOf(detailing)} target="_blank" rel="noreferrer">
                  Open
                </a>
              )}
            </>
          }
        />
      )}

      {consoleOf && <AppConsoleModal app={consoleOf.app} mode={consoleOf.mode} onClose={() => setConsoleOf(null)} />}

      {editing && (
        <AppConfigModal
          name={editing}
          onClose={() => setEditing(null)}
          onSaved={(id, label) => {
            trackJob(id, label);
          }}
        />
      )}

      {removing && (
        <DangerConfirm
          what="app"
          name={removing.name}
          verb="Delete"
          onCancel={() => setRemoving(null)}
          onConfirm={async (confirm) => {
            const { jobId } = await del<{ jobId: number }>(`/api/apps/${encodeURIComponent(removing.name)}`, {
              confirm,
            });
            trackJob(jobId, `Deleting ${removing.name}`);
          }}
          extra={
            <p className="modal-text" style={{ marginTop: 10 }}>
              The app and its containers are removed. Data written into its ix-volumes is kept.
            </p>
          }
        />
      )}

      {upgrading && (
        <AskFirst
          title={`Update ${upgrading.name}`}
          subtitle="The app stops while its new version is fetched and started."
          verb="Update"
          onCancel={() => setUpgrading(null)}
          onConfirm={async () => {
            const { jobId } = await post<{ jobId: number }>(`/api/apps/${encodeURIComponent(upgrading.name)}/upgrade`);
            trackJob(jobId, `Updating ${upgrading.name}`);
          }}
        >
          <p className="modal-text">
            {upgrading.title} is at {upgrading.version}. Its settings and data are kept. If the new version does not
            start, the reason is shown here and the app can be rolled back from TrueNAS.
          </p>
        </AskFirst>
      )}

      {!!jobs.length && (
        <div className="job-tray">
          {jobs.map((j) => (
            <JobProgress
              key={j.id}
              jobId={j.id}
              label={j.label}
              onDone={(done) => {
                void reload();
                const app = working[j.id];
                if (app) {
                  setBusy((b) => ({ ...b, [app]: "" }));
                  setWorking(({ [j.id]: _gone, ...rest }) => rest);
                }
                // A failure stays until somebody has read it.
                if (done.state === "SUCCESS") setTimeout(() => untrackJob(j.id), 6000);
              }}
              onDismiss={() => untrackJob(j.id)}
            />
          ))}
        </div>
      )}
    </>
  );
}

export { Icons };
