import { useCallback, useEffect, useState, type ReactElement } from "react";
import {
  ApiError,
  del,
  get,
  getConnection,
  post,
  put,
  retryFailed,
  setConnection,
  setNasAnswering,
  useResource,
} from "./api";
import { FailedJobs, Modal, Tabs } from "./ui";
import { Icons, TAGLINE } from "./components";
import { DatasetsPage, StoragePage } from "./storage";
import { AppsPage } from "./apps";
import { DisksPage } from "./disks";
import { AlertsPage, ServicesPage } from "./advanced";
import { SharesPage } from "./shares";
import { SnapshotsPage } from "./snapshots";
import { HomePage } from "./home";
import { FirstRunSetup } from "./first-run";
import { DriveMapPage } from "./drivemap";
import { SettingsPage, type Conn } from "./settings";
import { UsersPage } from "./users";
import { SafetyPage } from "./safety";
import { CatalogPage } from "./catalog";
import { FilesPage } from "./files-page";
import { NetworkPage } from "./network";
import { TerminalPage } from "./terminal";
import { ErrorBoundary } from "./error-boundary";
import { AdminContext } from "./role";
import { LockGate } from "./credentials";

/**
 * Named for what people want, not for how TrueNAS is organised.
 *
 * "Storage", "Sharing" and "System" are filing-cabinet labels: correct, and no
 * help at all to someone who came here to put a folder on the network. Each
 * entry is now the thing you would say out loud. The screens behind them are
 * unchanged — only the way in is different.
 */
type PageId = "home" | "drives" | "files" | "apps" | "sharing" | "safety" | "people" | "advanced" | "settings";

const PAGES: Array<{ id: PageId; label: string; icon: ReactElement }> = [
  { id: "home", label: "Home", icon: Icons.overview },
  { id: "drives", label: "Drive array map", icon: Icons.storage },
  { id: "files", label: "My files", icon: Icons.files },
  { id: "apps", label: "Apps", icon: Icons.apps },
  { id: "sharing", label: "Shared folders", icon: Icons.shares },
  { id: "safety", label: "Backups & checks", icon: Icons.services },
  { id: "people", label: "Household accounts", icon: Icons.users },
  { id: "advanced", label: "Advanced", icon: Icons.services },
  { id: "settings", label: "Settings", icon: Icons.settings },
];

const SUBS = {
  drives: [
    { id: "map", label: "Map" },
    { id: "pools", label: "Pools" },
    { id: "datasets", label: "Folders" },
    { id: "snapshots", label: "Snapshots" },
    { id: "disks", label: "Drives" },
  ],
  apps: [
    { id: "installed", label: "Installed" },
    { id: "catalog", label: "Add an app" },
  ],
  sharing: [
    { id: "shares", label: "Shared folders" },
    { id: "services", label: "Services" },
  ],
  advanced: [
    { id: "alerts", label: "Alerts" },
    { id: "network", label: "Network" },
    { id: "terminal", label: "Terminal" },
  ],
} as const;

/** #/page/sub — so a reload, a bookmark and the back button all land right. */
function readRoute(): [PageId, string] {
  const [raw, s] = window.location.hash.replace(/^#\/?/, "").split("/");
  // Bookmarks written before the sections were renamed still work.
  const p = ({ overview: "home", storage: "drives", system: "people" } as Record<string, string>)[raw] ?? raw;
  const page = (PAGES.some((x) => x.id === p) ? p : "home") as PageId;
  return [page, s ?? ""];
}

function useHashRoute(): [PageId, string, (p: PageId, sub?: string) => void] {
  const [state, setState] = useState<[PageId, string]>(readRoute);
  useEffect(() => {
    const onHash = () => setState(readRoute());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return [
    state[0],
    state[1],
    (p, tab) => {
      window.location.hash = tab ? `/${p}/${tab}` : `/${p}`;
      setState([p, tab ?? ""]);
    },
  ];
}

export interface Me {
  username: string;
  role: "admin" | "viewer";
}

/** What the running build calls itself, filled in from /api/session. */
interface Build {
  version: string;
  channel: string;
}

interface Session {
  authenticated: boolean;
  username: string | null;
  role: Me["role"] | null;
  mustChangePassword?: boolean;
  accountId?: string | null;
  theme?: string;
  version?: string;
  channel?: string;
}

export default function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [build, setBuild] = useState<Build | null>(null);
  const [forced, setForced] = useState<{ id: string; username: string } | null>(null);

  const readSession = useCallback(
    () =>
      get<Session>("/api/session")
        .then((s) => {
          setAuthed(s.authenticated);
          if (s.version) setBuild({ version: s.version, channel: s.channel ?? "" });
          if (s.authenticated && s.username && s.role) setMe({ username: s.username, role: s.role });
          setForced(
            s.mustChangePassword && s.accountId && s.username ? { id: s.accountId, username: s.username } : null,
          );
          // Only when this browser has no preference of its own. An empty
          // s.theme is the console's default — the OS preference picked in
          // main.tsx already stamped the right one, so leave it alone.
          if (s.theme && !localStorage.getItem("tnui:theme")) document.documentElement.dataset.theme = s.theme;
        })
        .catch(() => setAuthed(false)),
    [],
  );

  useEffect(() => {
    void readSession();
    const out = () => {
      setAuthed(false);
      setMe(null);
      setForced(null);
    };
    window.addEventListener("tnui:signed-out", out);
    return () => window.removeEventListener("tnui:signed-out", out);
  }, [readSession]);

  if (authed === null) return <div className="login-wrap" />;
  /*
   * Nothing else until the generated password is replaced.
   *
   * The server refuses every write from this account anyway, so letting the
   * console render normally would be an interface where everything fails with
   * the same message. This asks once, in the one place it can be acted on.
   */
  const screen =
    !authed || !me ? (
      <Login build={build} onIn={() => void readSession()} />
    ) : forced ? (
      <ForcedPasswordChange account={forced} onDone={() => void readSession()} />
    ) : (
      <AdminContext.Provider value={me.role === "admin"}>
        <LockGate admin={me.role === "admin"}>
          <Shell
            me={me}
            build={build}
            onOut={() => {
              setAuthed(false);
              setMe(null);
            }}
          />
        </LockGate>
      </AdminContext.Provider>
    );
  // The outer boundary catches a throw in sign-in, the forced-password screen
  // and the shell's own chrome; the one inside Shell handles the ordinary case
  // of a single page breaking without hiding the rest of the console.
  return <ErrorBoundary>{screen}</ErrorBoundary>;
}

/**
 * The console picked this password; the owner has not yet.
 *
 * Shown instead of the console rather than over it, because it is not a
 * suggestion — until it is done the server refuses every request that would
 * change anything.
 */
function ForcedPasswordChange({ account, onDone }: { account: { id: string; username: string }; onDone: () => void }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const mismatch = again.length > 0 && next !== again;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await put(`/api/accounts/${encodeURIComponent(account.id)}`, {
        password: next,
        currentPassword: current,
      });
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <form className="login-card" onSubmit={submit}>
        <h1>Choose a password</h1>
        <p className="login-sub">
          This console generated the password for <strong>{account.username}</strong> and printed it in its own log.
          Replace it before going any further — anyone who can read that log can sign in as you.
        </p>
        <label>
          The generated password
          <input
            type="password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            autoComplete="current-password"
            autoFocus
          />
        </label>
        <label>
          New password
          <input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" />
        </label>
        <label>
          New password again
          <input type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" />
        </label>
        {mismatch && (
          <div className="login-error" role="alert">
            Those two do not match.
          </div>
        )}
        {error && (
          <div className="login-error" role="alert">
            {error}
          </div>
        )}
        <button className="btn primary" type="submit" disabled={busy || !current || !next || next !== again}>
          {busy ? "Saving…" : "Set it and continue"}
        </button>
      </form>
    </div>
  );
}

function Login({ build, onIn }: { build: Build | null; onIn: (me: Me) => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [needCode, setNeedCode] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ username: string; role: Me["role"] }>("/api/login", {
        username,
        password,
        ...(code ? { code } : {}),
      });
      onIn({ username: r.username, role: r.role });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // The password was right and only the second factor is missing, so ask
      // for the code rather than making them retype everything.
      if ((err instanceof ApiError && err.body.mfaRequired === true) || /authenticator|code/i.test(message)) {
        setNeedCode(true);
      }
      setError(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <form className="login" onSubmit={submit}>
        <div style={{ display: "flex", alignItems: "center", gap: 11 }}>
          <div className="brand-mark">
            <Logo />
          </div>
          <div>
            <h1>EzNAS</h1>
            <p>Sign in to continue</p>
          </div>
        </div>
        <label className="login-field">
          <span>Username</span>
          <input
            name="username"
            autoFocus
            autoComplete="username"
            autoCapitalize="off"
            spellCheck={false}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />
        </label>
        <label className="login-field">
          <span>Password</span>
          <input
            name="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        {needCode && (
          <label className="login-field">
            <span>Code from your authenticator, or a recovery code</span>
            <input
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/[^0-9A-Za-z-]/g, "").slice(0, 12))}
            />
          </label>
        )}
        {error && (
          <span className="err" role="alert">
            {error}
          </span>
        )}
        <button type="submit" disabled={busy || !username || !password}>
          {busy ? "Checking…" : "Sign in"}
        </button>
        <p className="tagline">{TAGLINE}</p>
        {build && (
          <p className="tagline" style={{ marginTop: 2 }}>
            v{build.version}
            {build.channel ? ` · ${build.channel}` : ""}
          </p>
        )}
      </form>
    </div>
  );
}

function Shell({ me, build, onOut }: { me: Me; build: Build | null; onOut: () => void }) {
  const [page, sub, go] = useHashRoute();
  const [menu, setMenu] = useState(false);
  const { data: alerts } = useResource<NasAlert[]>("/api/alerts", 60_000);
  const { data: events, reload: reloadEvents } = useResource<Notice[]>("/api/events", 20_000);
  const { data: conns, reload: reloadConns } = useResource<Conn[]>("/api/connections", 60_000);
  // Skipping is for this tab only: a console with no server is a console
  // that cannot do anything, so the question comes back next time.
  const [skipSetup, setSkipSetup] = useState(() => sessionStorage.getItem("eznas:skip-setup") === "1");
  const { data: health, reload: reloadHealth } = useResource<{ connected: boolean; error: string | null }>(
    "/api/health",
    15_000,
  );
  const [checking, setChecking] = useState(false);
  /*
   * Only a server that exists can be unreachable: with none configured the
   * health check also says "not connected", and the page already explains
   * that in its own words.
   */
  const down = Boolean(health && !health.connected && conns?.length);
  // Told to the pages' error banners, which name the NAS as the reason while
  // it is down and ask again for what failed once it is back.
  useEffect(() => setNasAnswering(!down), [down]);
  const [showNotifs, setShowNotifs] = useState(false);
  const [outError, setOutError] = useState<string | null>(null);
  const admin = me.role === "admin";
  /*
   * A viewer cannot mark notices seen on the server — that is a write, and it
   * is refused — so the badge used to stay lit for good. For a viewer "seen"
   * is remembered in this browser instead: everything raised before the bell
   * was last opened.
   */
  const [seenAt, setSeenAt] = useState(() => Number(localStorage.getItem("tnui:notices-seen") ?? 0));

  const unseen = (events ?? []).filter((e) => (admin ? !e.seen : e.at > seenAt)).length;
  const nasAlerts = alerts ?? [];
  const alertCount = nasAlerts.length;
  /*
   * The server this browser chose, if it still exists.
   *
   * The choice lives in localStorage and outlives the server it names: remove
   * that server from another browser and every request here kept asking for
   * it, failing with "No TrueNAS server is configured yet" while the sidebar
   * showed the default as if it were in use.
   */
  const chosen = getConnection();
  const stale = Boolean(conns && chosen && !conns.some((c) => c.id === chosen));
  useEffect(() => {
    if (!stale || !conns) return;
    setConnection(null);
    // Everything on screen was asked of a server that is gone; ask again.
    if (conns.length) window.location.reload();
  }, [stale, conns]);
  const active = conns?.find((c) => c.id === chosen) ?? conns?.find((c) => c.isDefault) ?? conns?.[0];

  /*
   * The tabs this account may actually reach.
   *
   * Terminal is a root shell on the NAS, so the server refuses the WebSocket
   * upgrade for anyone who is not an admin. Leaving the tab visible would give
   * a viewer a terminal that connects, says "session ended" and never explains
   * why — so the tab is dropped from the list rather than shown and blocked.
   * Dropping it here also handles the bookmarked #/advanced/terminal, because
   * subOf falls back to the first tab whenever the requested one is not listed.
   */
  const tabsFor = (group: keyof typeof SUBS): ReadonlyArray<{ id: string; label: string }> =>
    group === "advanced" && me.role !== "admin" ? SUBS.advanced.filter((t) => t.id !== "terminal") : SUBS[group];

  const subOf = (group: keyof typeof SUBS): string => {
    const list = tabsFor(group);
    return list.some((t) => t.id === sub) ? sub : list[0].id;
  };

  /*
   * No server yet: set one up rather than show a dashboard with nothing in
   * it. Admins only, because adding a server is a write and a viewer would be
   * refused at the last step; a viewer sees the empty console and its
   * sentence about asking an administrator.
   */
  if (conns && conns.length === 0 && me.role === "admin" && !skipSetup) {
    return (
      <FirstRunSetup
        onDone={() => {
          void reloadConns();
          window.location.hash = "#/home";
          window.location.reload();
        }}
        onSkip={() => {
          sessionStorage.setItem("eznas:skip-setup", "1");
          setSkipSetup(true);
        }}
      />
    );
  }

  return (
    <div className="app">
      {menu && <div className="scrim" onClick={() => setMenu(false)} />}
      <aside className={`sidebar ${menu ? "open" : ""}`}>
        <div className="brand">
          <div className="brand-mark">
            <Logo />
          </div>
          <div style={{ minWidth: 0 }}>
            <div className="brand-name">EzNAS</div>
            <div className="brand-host">{active ? active.name : "no server yet"}</div>
          </div>
        </div>

        {(conns?.length ?? 0) > 1 && (
          <select
            className="picker"
            aria-label="Which server"
            value={active?.id ?? ""}
            onChange={(e) => {
              setConnection(e.target.value);
              window.location.reload();
            }}
          >
            {conns!.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.connected ? "" : " (offline)"}
              </option>
            ))}
          </select>
        )}

        <nav className="nav" aria-label="Sections">
          {PAGES.map((p) => (
            <a
              key={p.id}
              href={`#/${p.id}`}
              className={page === p.id ? "active" : ""}
              aria-current={page === p.id ? "page" : undefined}
              onClick={() => {
                go(p.id);
                setMenu(false);
              }}
            >
              {p.icon}
              {p.label}
            </a>
          ))}
        </nav>

        <div className="sidebar-foot">
          {health && !health.connected && (
            <span className="pill bad" role="status" title={health.error ?? ""}>
              ⚠ NAS unreachable
            </span>
          )}
          {active && (
            <a
              className="link-btn"
              // The scheme the server was saved with: a NAS added as ws:// has
              // no https page to open.
              href={active.url
                .replace(/^ws(s?):/, (_m, tls: string) => `http${tls}:`)
                .replace(/\/api\/current\/?$/, "")
                .replace(/\/websocket\/?$/, "")}
              target="_blank"
              rel="noreferrer"
              style={{ textAlign: "center" }}
            >
              Open TrueNAS ↗
            </a>
          )}
          <div className="whoami">
            <span>{me.username}</span>
            {me.role === "viewer" && <span className="pill mute">view only</span>}
          </div>
          {build && (
            <a
              className="build-badge"
              href={`#/settings`}
              onClick={() => go("settings")}
              title="What is running, and whether there is anything newer"
            >
              v{build.version}
              {build.channel ? ` · ${build.channel}` : ""}
            </a>
          )}
          {outError && (
            <span className="pill bad" role="alert" title={outError}>
              Could not sign out
            </span>
          )}
          <button
            className="link-btn"
            onClick={async () => {
              setOutError(null);
              try {
                await post("/api/logout");
                onOut();
              } catch (e) {
                // Still signed in: saying otherwise would leave the session
                // open on a machine somebody believes they have left.
                setOutError(e instanceof Error ? e.message : String(e));
              }
            }}
          >
            Sign out
          </button>
        </div>
      </aside>

      <main className="main">
        <div className="topbar">
          <button className="menu-btn" onClick={() => setMenu(true)} aria-label="Menu">
            <svg
              viewBox="0 0 24 24"
              width="17"
              height="17"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
            >
              <path d="M4 7h16M4 12h16M4 17h16" />
            </svg>
          </button>
          <button
            className="menu-btn bell"
            onClick={() => {
              setShowNotifs(true);
              if (admin) {
                void post("/api/events")
                  .then(() => reloadEvents())
                  .catch(() => undefined);
              } else {
                const t = Date.now();
                localStorage.setItem("tnui:notices-seen", String(t));
                setSeenAt(t);
              }
            }}
            aria-label={unseen + alertCount > 0 ? `Notifications, ${unseen + alertCount} to read` : "Notifications"}
            title="Alerts and disk notifications"
          >
            <svg
              viewBox="0 0 24 24"
              width="17"
              height="17"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M12 3a6 6 0 0 0-6 6c0 4-2 5-2 7h16c0-2-2-3-2-7a6 6 0 0 0-6-6z" />
              <path d="M10 20a2 2 0 0 0 4 0" />
            </svg>
            {unseen + alertCount > 0 && <span className="bell-dot">{unseen + alertCount}</span>}
          </button>
        </div>

        {down && (
          <div className="error-banner with-action" role="status">
            <div>
              <strong>The NAS is not answering</strong>
              {health?.error && <div>{health.error}</div>}
              <div>
                Anything still on screen is what was last loaded. This goes away by itself when the NAS answers again.
              </div>
            </div>
            <button
              className="btn small"
              disabled={checking}
              onClick={() => {
                setChecking(true);
                void Promise.all([reloadHealth(), retryFailed()]).finally(() => setChecking(false));
              }}
            >
              {checking ? "Trying…" : "Retry"}
            </button>
          </div>
        )}

        <FailedJobs />

        <ErrorBoundary key={`${page}/${sub}`}>
          {page === "home" && <HomePage go={(p, tab) => go(p as PageId, tab)} />}
          {page === "files" && <FilesPage />}
          {page === "people" && <UsersPage />}
          {page === "settings" && <SettingsPage me={me} />}

          {page === "drives" && (
            <>
              <Tabs tabs={SUBS.drives} active={subOf("drives") as "map"} onChange={(id) => go("drives", id)} />
              {subOf("drives") === "map" && <DriveMapPage />}
              {subOf("drives") === "pools" && <StoragePage />}
              {subOf("drives") === "datasets" && <DatasetsPage />}
              {subOf("drives") === "snapshots" && <SnapshotsPage />}
              {subOf("drives") === "disks" && <DisksPage />}
            </>
          )}

          {page === "apps" && (
            <>
              <Tabs tabs={SUBS.apps} active={subOf("apps") as "installed"} onChange={(id) => go("apps", id)} />
              {subOf("apps") === "installed" && <AppsPage admin={me.role === "admin"} />}
              {subOf("apps") === "catalog" && <CatalogPage />}
            </>
          )}

          {page === "sharing" && (
            <>
              <Tabs tabs={SUBS.sharing} active={subOf("sharing") as "shares"} onChange={(id) => go("sharing", id)} />
              {subOf("sharing") === "shares" && <SharesPage />}
              {subOf("sharing") === "services" && <ServicesPage />}
            </>
          )}

          {page === "safety" && <SafetyPage />}

          {page === "advanced" && (
            <>
              <Tabs
                tabs={tabsFor("advanced") as ReadonlyArray<{ id: "alerts"; label: string }>}
                active={subOf("advanced") as "alerts"}
                onChange={(id) => go("advanced", id)}
              />
              {subOf("advanced") === "alerts" && <AlertsPage />}
              {subOf("advanced") === "network" && <NetworkPage />}
              {subOf("advanced") === "terminal" && me.role === "admin" && <TerminalPage />}
            </>
          )}
        </ErrorBoundary>
      </main>

      {showNotifs && (
        <Notifications
          events={events ?? []}
          alerts={nasAlerts}
          admin={admin}
          seenAt={seenAt}
          onAlerts={() => {
            setShowNotifs(false);
            go("advanced", "alerts");
          }}
          onClose={() => setShowNotifs(false)}
          onCleared={() => void reloadEvents()}
        />
      )}
    </div>
  );
}

interface Notice {
  id: string;
  at: number;
  level: "info" | "warn" | "bad";
  category: string;
  key: string;
  title: string;
  detail: string;
  server: string;
  seen: boolean;
}

/** An alert TrueNAS itself raised, as /api/alerts lists it. */
interface NasAlert {
  uuid: string;
  level: string;
  text: string;
  at: number;
}

const ago = (ms: number, now: number) => {
  const m = Math.round((now - ms) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
};

const LEVEL_WORD = { bad: "Problem", warn: "Warning", info: "Note" } as Record<string, string>;

function Notifications({
  events,
  alerts,
  admin,
  seenAt,
  onAlerts,
  onClose,
  onCleared,
}: {
  events: Notice[];
  alerts: NasAlert[];
  admin: boolean;
  seenAt: number;
  onAlerts: () => void;
  onClose: () => void;
  onCleared: () => void;
}) {
  const [checking, setChecking] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Read once when the dialog opens, so the ages do not shift under the reader.
  const [now] = useState(() => Date.now());

  // Worst first, then newest: somebody opening this wants the problem, not the
  // most recent thing that happened to be logged.
  const rank = { bad: 0, warn: 1, info: 2 } as Record<string, number>;
  const sorted = [...events].sort((a, b) => (rank[a.level] ?? 3) - (rank[b.level] ?? 3) || b.at - a.at);
  const serious = (level: string) => ["CRITICAL", "ERROR", "ALERT", "EMERGENCY"].includes(level);

  return (
    <Modal
      title="Notifications"
      subtitle="What this console noticed, and the alerts TrueNAS itself has raised."
      onClose={onClose}
      busy={checking || clearing}
      wide
      footer={
        <>
          {admin && (
            <button
              className="btn"
              style={{ marginRight: "auto", flex: "none" }}
              disabled={checking || clearing}
              onClick={async () => {
                setChecking(true);
                setError(null);
                try {
                  await post("/api/events/check");
                  onCleared();
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                } finally {
                  setChecking(false);
                }
              }}
            >
              {checking ? "Checking…" : "Check now"}
            </button>
          )}
          {admin && sorted.length > 0 && (
            <button
              className="btn"
              disabled={checking || clearing}
              onClick={async () => {
                setClearing(true);
                setError(null);
                try {
                  await del("/api/events");
                  onCleared();
                  onClose();
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                  setClearing(false);
                }
              }}
            >
              {clearing ? "Clearing…" : "Clear all"}
            </button>
          )}
          <button className="btn primary" onClick={onClose} disabled={checking || clearing}>
            Close
          </button>
        </>
      }
    >
      {error && (
        <div className="error-banner" role="alert">
          {error}
        </div>
      )}
      {sorted.length === 0 && alerts.length === 0 ? (
        <p className="modal-text">
          Nothing to report. Pools, space, temperatures, drive errors, apps and scrubs are checked every minute.
        </p>
      ) : (
        <div className="notice-list">
          {alerts.map((a) => (
            <div key={`nas-${a.uuid}`} className={`notice ${serious(a.level) ? "bad" : ""}`}>
              <span aria-hidden="true">{serious(a.level) ? "🔴" : "🟡"}</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 600 }}>{serious(a.level) ? "Problem" : "Warning"} from TrueNAS</div>
                <div style={{ color: "var(--muted)", marginTop: 2 }}>{a.text}</div>
                <div className="stat-foot">
                  TrueNAS alert{a.at ? ` · ${ago(a.at, now)}` : ""} ·{" "}
                  <button className="link-btn" style={{ display: "inline", padding: 0 }} onClick={onAlerts}>
                    open Alerts
                  </button>
                </div>
              </div>
            </div>
          ))}
          {sorted.map((e) => (
            <div key={e.id} className={`notice ${e.level === "bad" ? "bad" : ""}`}>
              <span aria-hidden="true">{e.level === "bad" ? "🔴" : e.level === "warn" ? "🟡" : "🔵"}</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontWeight: 600 }}>
                  <span className="sr-only">{LEVEL_WORD[e.level] ?? "Note"}: </span>
                  {e.title}
                </div>
                <div style={{ color: "var(--muted)", marginTop: 2 }}>{e.detail}</div>
                <div className="stat-foot">
                  {e.category}
                  {e.server ? ` · ${e.server}` : ""} · {ago(e.at, now)}
                  {(admin ? !e.seen : e.at > seenAt) && " · new"}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

const Logo = () => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="var(--accent-ink)"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <ellipse cx="12" cy="6" rx="8" ry="3" />
    <path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6" />
    <path d="M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6" />
  </svg>
);
