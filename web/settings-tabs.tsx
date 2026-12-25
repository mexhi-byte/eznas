import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import { ApiError, del, get, post, put, useResource, watchJob, type Job } from "./api";
import { Card, Empty, ErrorBanner, Loading, Pill } from "./components";
import { DangerConfirm, Field, Input, JobProgress, Modal, Select, Toggle, useSubmit } from "./ui";

/* --------------------------------------------------------------- activity */

interface AuditEntry {
  ts: number;
  accountId: string | null;
  username: string | null;
  method: string;
  path: string;
  status: number;
}

/**
 * Who did what, and when. One line per state-changing API call, newest first.
 *
 * Admin-only because it reveals every admin's writes — a viewer who could read
 * it would know more than the role allows them to see anywhere else. The
 * server enforces that too; this is only what to show when the tab is here.
 */
export function ActivityTab() {
  const { data, error, reload } = useResource<AuditEntry[]>("/api/audit?limit=200", 30_000);
  // The clock the ages are measured from, moved on with the list.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  const when = (ts: number) => {
    const m = Math.round((now - ts) / 60_000);
    if (m < 1) return "just now";
    if (m < 60) return `${m}m ago`;
    const h = Math.round(m / 60);
    return h < 24 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
  };

  // The path is already compact; the method goes in front, and /api is dropped
  // because every row has it and reading twenty "/api/" prefixes is noise.
  const prettyPath = (p: string): string => p.replace(/^\/api\//, "");

  const tone = (status: number): "ok" | "warn" | "bad" => {
    if (status >= 500) return "bad";
    if (status >= 400) return "warn";
    return "ok";
  };

  return (
    <Card
      title="Activity"
      action={
        <button className="btn" onClick={() => void reload()}>
          Refresh
        </button>
      }
    >
      <p className="modal-text" style={{ marginTop: 0 }}>
        Every state-changing API call this console has handled, newest first. Rotated at five megabytes with one copy
        kept, so an attacker who could log in long enough to fill the log could overwrite their own trail — anything
        older than that belongs in an external log drain.
      </p>
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {!data ? (
        error ? null : (
          <Loading />
        )
      ) : data.length === 0 ? (
        <Empty>Nothing has been changed through this console yet.</Empty>
      ) : (
        <div className="activity-list">
          {data.map((e, i) => (
            <div key={`${e.ts}-${i}`} className="activity-row">
              <span className="activity-when" title={new Date(e.ts).toLocaleString()}>
                {when(e.ts)}
              </span>
              <span className="activity-who">{e.username ?? "—"}</span>
              <span className="activity-what">
                <span className="activity-method">{e.method}</span> {prettyPath(e.path)}
              </span>
              <span className={`pill ${tone(e.status)}`} title={e.status >= 400 ? "refused or failed" : "done"}>
                <i className="dot" />
                {e.status >= 400 ? "✕ " : ""}
                {e.status}
              </span>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------- appearance */

const THEMES = [
  { id: "midnight", name: "Midnight", note: "dark, blue", colors: ["#080b10", "#10151d", "#45b8f5", "#3ddc97"] },
  { id: "daylight", name: "Daylight", note: "light", colors: ["#f4f6f9", "#ffffff", "#1c7fc4", "#1a9c68"] },
  { id: "glacier", name: "Glacier", note: "cool grey", colors: ["#1a2029", "#262f3b", "#8fc0e0", "#9dc99b"] },
  { id: "ember", name: "Ember", note: "warm dark", colors: ["#12100e", "#1e1a16", "#f0a24a", "#a8c86a"] },
  { id: "nord", name: "Nord", note: "slate and pastel", colors: ["#2e3440", "#3b4252", "#88c0d0", "#a3be8c"] },
  { id: "dracula", name: "Dracula", note: "purple and pink", colors: ["#282a36", "#343746", "#bd93f9", "#50fa7b"] },
  { id: "cyberpunk", name: "Cyberpunk", note: "black and neon", colors: ["#07070b", "#101018", "#00e5a0", "#ff2e63"] },
  { id: "cozy", name: "Cozy", note: "warm brown, night", colors: ["#1c1714", "#26201b", "#e0a878", "#a8c08a"] },
];

export function AppearanceTab({ theme, onTheme }: { theme: string; onTheme: (t: string) => void }) {
  return (
    <Card title="Theme">
      <div className="theme-grid">
        {THEMES.map((t) => (
          <button
            key={t.id}
            className={`theme-card ${theme === t.id ? "on" : ""}`}
            aria-pressed={theme === t.id}
            onClick={() => onTheme(t.id)}
          >
            <div className="theme-swatch">
              {t.colors.map((c) => (
                <i key={c} style={{ background: c }} />
              ))}
            </div>
            <span className="theme-name">
              {t.name}
              <small>{t.note}</small>
            </span>
          </button>
        ))}
      </div>
      <p className="modal-text" style={{ marginTop: 14 }}>
        Applied immediately and remembered on this device, and saved as the default for anyone who signs in here.
      </p>
    </Card>
  );
}

/* --------------------------------------------------------------- security */

/**
 * Two-factor authentication, for the account you are signed in with.
 *
 * It used to be one switch for the whole console, which made no sense once
 * more than one person could sign in: turning it on for yourself would have
 * demanded a code from everybody, out of an authenticator only you hold.
 */
export function SecurityTab({ me }: { me: { username: string; role: "admin" | "viewer" } }) {
  const {
    data: everyone,
    error: accountsError,
    reload: reloadAccounts,
  } = useResource<Array<{ username: string; mfa: boolean; recoveryRemaining: number }>>("/api/accounts", 0);
  const mine = everyone?.find((a) => a.username === me.username);
  // Unknown is not "off". When the accounts could not be read, saying the
  // second factor is off invited setting it up again over one that is on.
  const known = Boolean(mine);
  const mfa = { enabled: mine?.mfa ?? false, recoveryRemaining: mine?.recoveryRemaining ?? 0 };
  const onChanged = () => void reloadAccounts();

  /*
   * Replacing or removing a second factor takes proof: a current code, or the
   * password. A session alone used to be enough to enrol a new authenticator
   * over the old — which is exactly what somebody at an unlocked screen would
   * do. Setting one up for the first time takes the password, for the same reason.
   */
  const [asking, setAsking] = useState(false);
  const [password, setPassword] = useState("");
  const [current, setCurrent] = useState("");
  const [enrolling, setEnrolling] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState("");
  const [recovery, setRecovery] = useState<string[] | null>(null);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState<"yes" | "manual" | null>(null);
  const codesBox = useRef<HTMLTextAreaElement | null>(null);
  const [disabling, setDisabling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function reset() {
    setAsking(false);
    setEnrolling(null);
    setPassword("");
    setCurrent("");
    setCode("");
    setError(null);
  }

  async function begin() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      // Either proves it: a code from the factor being replaced, or the
      // password. With no factor set yet, the password is what the server asks.
      const r = await post<{ secret: string; uri: string }>("/api/mfa/begin", {
        ...(password ? { currentPassword: password } : {}),
        ...(current ? { code: current } : {}),
      });
      setEnrolling(r);
      setAsking(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ recovery: string[] }>("/api/mfa/enable", { code });
      setRecovery(r.recovery);
      setSaved(false);
      setCopied(null);
      reset();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  /*
   * navigator.clipboard exists only on https and localhost. Most of these
   * consoles are reached over plain http on a LAN address, where the button
   * used to do nothing at all — on the one screen whose contents are shown
   * once.
   */
  async function copyCodes() {
    const text = (recovery ?? []).join("\n");
    try {
      if (!navigator.clipboard) throw new Error("no clipboard");
      await navigator.clipboard.writeText(text);
      setCopied("yes");
      return;
    } catch {
      const box = codesBox.current;
      if (box) {
        box.focus();
        box.select();
        try {
          if (document.execCommand("copy")) {
            setCopied("yes");
            return;
          }
        } catch {
          /* fall through to asking */
        }
      }
      setCopied("manual");
    }
  }

  return (
    <>
      <Card title="Two-factor authentication">
        {accountsError && !known && (
          <ErrorBanner>Could not read whether two-factor authentication is on: {accountsError}</ErrorBanner>
        )}
        <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          {known ? (
            <Pill state={mfa.enabled ? "ONLINE" : "STOPPED"}>{mfa.enabled ? "on" : "off"}</Pill>
          ) : (
            <span className="pill mute">{accountsError ? "unknown" : "checking…"}</span>
          )}
          <span style={{ flex: 1, minWidth: 200, fontSize: 13, color: "var(--muted)" }}>
            {!known
              ? "Not known yet."
              : mfa.enabled
                ? `A code from your authenticator app is required to sign in. ${mfa.recoveryRemaining} recovery code${mfa.recoveryRemaining === 1 ? "" : "s"} left.`
                : "Sign-in needs only the password. Adding a second factor means a leaked password is not enough on its own."}
          </span>
          {known && mfa.enabled && (
            <>
              <button className="btn" style={{ flex: "none" }} onClick={() => setAsking(true)}>
                Move to another phone
              </button>
              <button
                className="btn danger"
                style={{ flex: "none" }}
                onClick={() => {
                  reset();
                  setDisabling(true);
                }}
              >
                Turn off
              </button>
            </>
          )}
          {known && !mfa.enabled && (
            <button className="btn primary" style={{ flex: "none" }} disabled={busy} onClick={() => setAsking(true)}>
              Set up
            </button>
          )}
          {!known && accountsError && (
            <button className="btn" style={{ flex: "none" }} onClick={onChanged}>
              Try again
            </button>
          )}
        </div>
        {error && !asking && !enrolling && !disabling && <ErrorBanner>{error}</ErrorBanner>}
      </Card>

      {asking && (
        <Modal
          title={mfa.enabled ? "Move two-factor to another phone" : "Set up two-factor authentication"}
          subtitle={
            mfa.enabled
              ? "First, prove it is you — with either of these."
              : "First, your password — so nobody at an unlocked screen can do this for you."
          }
          onClose={reset}
          busy={busy}
          footer={
            <>
              <button className="btn" onClick={reset} disabled={busy}>
                Cancel
              </button>
              <button
                className="btn primary"
                disabled={busy || (mfa.enabled ? !password && !current : !password)}
                onClick={() => void begin()}
              >
                {busy ? "Checking…" : "Continue"}
              </button>
            </>
          }
        >
          {mfa.enabled && (
            <Field
              label="A current code, or a recovery code"
              hint="From the authenticator this account uses now. It stops working once the new one is confirmed."
            >
              <Input
                value={current}
                onChange={(e) => setCurrent(e.target.value.replace(/[^0-9A-Za-z-]/g, "").slice(0, 12))}
                onKeyDown={(e) => e.key === "Enter" && (password || current) && void begin()}
                autoComplete="one-time-code"
                inputMode="numeric"
                autoFocus
              />
            </Field>
          )}
          <Field
            label={mfa.enabled ? "Or your password" : "Your password"}
            hint={mfa.enabled ? "For when the old phone is gone." : undefined}
          >
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && (password || current) && void begin()}
              autoComplete="current-password"
            />
          </Field>
          {error && <ErrorBanner>{error}</ErrorBanner>}
        </Modal>
      )}

      {enrolling && (
        <Modal
          title="Set up two-factor authentication"
          subtitle="Scan this with Google Authenticator, 1Password, Aegis or similar."
          onClose={reset}
          busy={busy}
          footer={
            <>
              <button className="btn" onClick={reset} disabled={busy}>
                Cancel
              </button>
              <button className="btn primary" disabled={busy || code.length < 6} onClick={() => void confirm()}>
                {busy ? "Checking…" : "Confirm"}
              </button>
            </>
          }
        >
          <div style={{ display: "grid", placeItems: "center", padding: "6px 0" }}>
            <QrCode text={enrolling.uri} />
          </div>
          <Field label="Or type this secret in by hand">
            <Input readOnly value={enrolling.secret} onFocus={(e) => e.currentTarget.select()} />
          </Field>
          <Field label="Enter the six-digit code to confirm">
            <Input
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              onKeyDown={(e) => e.key === "Enter" && code.length === 6 && void confirm()}
              placeholder="000000"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
            />
          </Field>
          {error && <ErrorBanner>{error}</ErrorBanner>}
        </Modal>
      )}

      {recovery && (
        <Modal
          title="Save your recovery codes"
          subtitle="Shown once. Each works a single time, for when the phone is not to hand."
          onClose={() => setRecovery(null)}
          // Not dismissed by a stray Escape or a click beside it: there is no
          // way to see these again.
          locked
          footer={
            <button className="btn primary" disabled={!saved} onClick={() => setRecovery(null)}>
              Done
            </button>
          }
        >
          <textarea
            ref={codesBox}
            className="input mono"
            readOnly
            rows={Math.max(4, Math.ceil(recovery.length / 2) + 4)}
            style={{ fontSize: 13, resize: "none", lineHeight: 1.7 }}
            value={recovery.join("\n")}
            aria-label="Recovery codes"
            onFocus={(e) => e.currentTarget.select()}
          />
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 12, flexWrap: "wrap" }}>
            <button className="btn" style={{ flex: "none" }} onClick={() => void copyCodes()}>
              Copy all
            </button>
            <span className="field-hint" role="status">
              {copied === "yes"
                ? "✓ Copied."
                : copied === "manual"
                  ? "This browser would not copy them. They are selected — press Ctrl+C or ⌘C."
                  : ""}
            </span>
          </div>
          <div style={{ marginTop: 14 }}>
            <Toggle checked={saved} onChange={setSaved} label="I have saved these somewhere I can find them" />
          </div>
        </Modal>
      )}

      {disabling && (
        <DangerConfirm
          what="two-factor authentication"
          name="off"
          verb="Turn"
          onCancel={() => {
            setDisabling(false);
            reset();
          }}
          onConfirm={async () => {
            await post("/api/mfa/disable", {
              ...(current ? { code: current } : {}),
              ...(password ? { currentPassword: password } : {}),
            });
            onChanged();
          }}
          extra={
            <>
              <Field label="A current code, or a recovery code">
                <Input
                  value={current}
                  onChange={(e) => setCurrent(e.target.value.replace(/[^0-9A-Za-z-]/g, "").slice(0, 12))}
                  placeholder="000000"
                  autoComplete="one-time-code"
                />
              </Field>
              <Field label="Or your password">
                <Input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                />
              </Field>
            </>
          }
        />
      )}
    </>
  );
}

/**
 * A QR code, rendered locally.
 *
 * The obvious alternative — an <img> pointing at a chart service — would post
 * the TOTP secret to a third party to have it drawn, which is a strange thing
 * to do with the one value the second factor depends on.
 *
 * The encoder is a library rather than hand-rolled: a subtly wrong matrix still
 * looks like a QR code and simply fails to scan, which is a miserable thing to
 * debug during enrolment.
 */
function QrCode({ text }: { text: string }) {
  const qr = QRCode.create(text, { errorCorrectionLevel: "L" });
  const size = qr.modules.size;
  const data = qr.modules.data;
  const scale = 5;
  const quiet = 4;
  const total = (size + quiet * 2) * scale;

  const rects = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!data[y * size + x]) continue;
      rects.push(
        <rect
          key={`${x}-${y}`}
          x={(x + quiet) * scale}
          y={(y + quiet) * scale}
          width={scale}
          height={scale}
          fill="#000"
        />,
      );
    }
  }

  return (
    <svg
      width={total}
      height={total}
      viewBox={`0 0 ${total} ${total}`}
      style={{ borderRadius: 8, maxWidth: "100%", height: "auto" }}
      role="img"
      aria-label="QR code for the authenticator app. The same secret is written out below."
    >
      <rect width={total} height={total} fill="#fff" />
      {rects}
    </svg>
  );
}

/* ---------------------------------------------------------- notifications */

export interface WatchConfig {
  poolHealth: boolean;
  capacity: boolean;
  capacityPercent: number;
  temperature: boolean;
  temperatureC: number;
  zfsErrors: boolean;
  apps: boolean;
  scrubs: boolean;
  updates: boolean;
  consoleUpdates: boolean;
  reachability: boolean;
}

export type WebhookKind = "discord" | "telegram" | "ntfy" | "generic";

export interface Webhook {
  id: string;
  kind: WebhookKind;
  url: string;
  botToken?: string;
  chatId?: string;
  topic?: string;
  enabled: boolean;
  level: "info" | "warn" | "bad";
}

const KINDS: Array<{ id: WebhookKind; label: string; hint: string }> = [
  { id: "discord", label: "Discord", hint: "Server Settings → Integrations → Webhooks → Copy Webhook URL." },
  { id: "telegram", label: "Telegram", hint: "Make a bot with @BotFather, then message it once and use your chat id." },
  { id: "ntfy", label: "ntfy", hint: "Pick any topic name and subscribe to it in the ntfy app. No account needed." },
  {
    id: "generic",
    label: "Anything else",
    hint: "A plain JSON POST — Slack, Home Assistant, Gotify, your own script.",
  },
];

export function NotificationsTab({
  notify,
  onSaved,
}: {
  notify: {
    watchDisks: boolean;
    email: boolean;
    recipients: string[];
    watch: WatchConfig;
    emailLevel: "info" | "warn" | "bad";
    webhooks: Webhook[];
    greetName: string;
    digest?: "off" | "weekly";
  };
  onSaved: () => void;
}) {
  const [watchDisks, setWatchDisks] = useState(notify.watchDisks);
  const [watch, setWatch] = useState<WatchConfig>(notify.watch);
  const [email, setEmail] = useState(notify.email);
  const [emailLevel, setEmailLevel] = useState(notify.emailLevel);
  const [recipients, setRecipients] = useState(notify.recipients.join(", "));
  const [testing, setTesting] = useState<Note | null>(null);
  const [hooks, setHooks] = useState<Webhook[]>(notify.webhooks ?? []);
  const [greetName, setGreetName] = useState(notify.greetName ?? "");
  const [hookNote, setHookNote] = useState<Note | null>(null);
  const [digest, setDigest] = useState<"off" | "weekly">(notify.digest ?? "off");
  const [savedAt, setSavedAt] = useState(false);
  const [digestNote, setDigestNote] = useState<Note | null>(null);

  async function sendDigestNow() {
    setDigestNote({ state: "busy", text: "Putting the summary together…" });
    try {
      const r = await post<{ title?: string }>("/api/console/digest/send");
      setDigestNote({ state: "ok", text: `Sent${r.title ? `: ${r.title}` : "."}` });
    } catch (e) {
      setDigestNote({ state: "bad", text: e instanceof Error ? e.message : String(e) });
    }
  }

  const patchHook = (i: number, patch: Partial<Webhook>) =>
    setHooks(hooks.map((h, j) => (j === i ? { ...h, ...patch } : h)));

  async function testHook(h: Webhook) {
    setHookNote({ state: "busy", text: "Sending…" });
    try {
      await post("/api/notify/test", h);
      setHookNote({ state: "ok", text: "Sent. Check your phone." });
    } catch (e) {
      setHookNote({ state: "bad", text: e instanceof Error ? e.message : String(e) });
    }
  }

  const set = <K extends keyof WatchConfig>(k: K, v: WatchConfig[K]) => setWatch({ ...watch, [k]: v });

  const { busy, error, submit } = useSubmit(async () => {
    await put("/api/settings", {
      notify: {
        watchDisks,
        email,
        emailLevel,
        watch,
        recipients: recipients
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        webhooks: hooks,
        greetName,
        digest,
      },
    });
    setSavedAt(true);
    onSaved();
  });

  async function sendTest() {
    setTesting({ state: "busy", text: "Sending…" });
    try {
      await post("/api/mail/test", {
        to: recipients
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      });
      setTesting({ state: "ok", text: "Sent. If it does not arrive, check the SMTP settings under Email." });
    } catch (e) {
      setTesting({ state: "bad", text: e instanceof Error ? e.message : String(e) });
    }
  }

  return (
    <>
      <Card title="What this console watches">
        <p className="modal-text" style={{ marginTop: 0 }}>
          Checked every minute, independently of TrueNAS's own alerts. A condition that is already in the list is not
          raised again, so a pool sitting above its limit is one notification rather than one a minute.
        </p>

        <div className="grid" style={{ gap: 12, marginTop: 14 }}>
          <Toggle checked={watchDisks} onChange={setWatchDisks} label="Disks appearing or disappearing" />
          <Toggle checked={watch.poolHealth} onChange={(v) => set("poolHealth", v)} label="A pool becoming unhealthy" />
          <Toggle
            checked={watch.zfsErrors}
            onChange={(v) => set("zfsErrors", v)}
            label="Read, write or checksum errors on a drive"
          />
          <Toggle checked={watch.apps} onChange={(v) => set("apps", v)} label="An app stopping on its own" />
          <Toggle
            checked={watch.scrubs}
            onChange={(v) => set("scrubs", v)}
            label="A scrub finishing, and what it found"
          />
          <Toggle
            checked={watch.updates}
            onChange={(v) => set("updates", v)}
            label="TrueNAS having an update available"
          />
          <Toggle
            checked={watch.consoleUpdates}
            onChange={(v) => set("consoleUpdates", v)}
            label="A new version of this console being released"
          />
          <Toggle checked={watch.reachability} onChange={(v) => set("reachability", v)} label="The NAS not answering" />

          <div>
            <Toggle checked={watch.capacity} onChange={(v) => set("capacity", v)} label="A pool filling up" />
            {watch.capacity && (
              <Field label="Tell me at" hint="ZFS slows down noticeably past about 90%.">
                <div className="row">
                  <Input
                    type="number"
                    min={50}
                    max={99}
                    value={String(watch.capacityPercent)}
                    onChange={(e) => set("capacityPercent", Number(e.target.value))}
                  />
                  <span className="field-hint" style={{ alignSelf: "center" }}>
                    % full
                  </span>
                </div>
              </Field>
            )}
          </div>

          <div>
            <Toggle checked={watch.temperature} onChange={(v) => set("temperature", v)} label="A drive running hot" />
            {watch.temperature && (
              <Field label="Tell me at" hint="Spinning drives are happy under about 40°C and worrying past 50.">
                <div className="row">
                  <Input
                    type="number"
                    min={30}
                    max={80}
                    value={String(watch.temperatureC)}
                    onChange={(e) => set("temperatureC", Number(e.target.value))}
                  />
                  <span className="field-hint" style={{ alignSelf: "center" }}>
                    °C
                  </span>
                </div>
              </Field>
            )}
          </div>
        </div>
      </Card>

      <div style={{ marginTop: 16 }}>
        <Card title="On your phone">
          <p className="modal-text" style={{ marginTop: 0 }}>
            Push the same notifications somewhere you will actually see them. Nobody opens a server dashboard on a
            Saturday, and a drive failing at 2am matters within the hour.
          </p>

          <Field label="Call me" hint="Optional. Puts your name in the message so it reads like a person wrote it.">
            <Input
              value={greetName}
              onChange={(e) => setGreetName(e.target.value)}
              placeholder="Mexhit"
              style={{ maxWidth: 240 }}
            />
          </Field>

          <div className="grid" style={{ gap: 12, marginTop: 6 }}>
            {hooks.map((h, i) => {
              const kind = KINDS.find((k) => k.id === h.kind);
              return (
                <div key={h.id} className="hook-card">
                  <div className="hook-top">
                    <Select value={h.kind} onChange={(e) => patchHook(i, { kind: e.target.value as WebhookKind })}>
                      {KINDS.map((k) => (
                        <option key={k.id} value={k.id}>
                          {k.label}
                        </option>
                      ))}
                    </Select>
                    <Select value={h.level} onChange={(e) => patchHook(i, { level: e.target.value as "warn" })}>
                      <option value="bad">Only problems</option>
                      <option value="warn">Problems and warnings</option>
                      <option value="info">Everything</option>
                    </Select>
                    <Toggle checked={h.enabled} onChange={(v) => patchHook(i, { enabled: v })} label="On" />
                    <button className="btn" disabled={hookNote?.state === "busy"} onClick={() => void testHook(h)}>
                      Test
                    </button>
                    <button className="btn danger" onClick={() => setHooks(hooks.filter((_, j) => j !== i))}>
                      Remove
                    </button>
                  </div>

                  {h.kind === "telegram" ? (
                    <div className="row">
                      <Field label="Bot token">
                        <Input
                          type="password"
                          autoComplete="off"
                          data-1p-ignore
                          data-lpignore="true"
                          value={h.botToken ?? ""}
                          onChange={(e) => patchHook(i, { botToken: e.target.value })}
                          placeholder="123456:ABC-DEF…"
                        />
                      </Field>
                      <Field label="Chat id">
                        <Input
                          value={h.chatId ?? ""}
                          onChange={(e) => patchHook(i, { chatId: e.target.value })}
                          placeholder="123456789"
                        />
                      </Field>
                    </div>
                  ) : h.kind === "ntfy" ? (
                    <div className="row">
                      <Field label="Server">
                        <Input
                          value={h.url}
                          onChange={(e) => patchHook(i, { url: e.target.value })}
                          placeholder="https://ntfy.sh"
                        />
                      </Field>
                      <Field label="Topic">
                        <Input
                          value={h.topic ?? ""}
                          onChange={(e) => patchHook(i, { topic: e.target.value })}
                          placeholder="my-nas-alerts"
                        />
                      </Field>
                    </div>
                  ) : (
                    <Field label="Webhook URL">
                      <Input
                        value={h.url}
                        onChange={(e) => patchHook(i, { url: e.target.value })}
                        placeholder="https://…"
                      />
                    </Field>
                  )}

                  <p className="field-hint">{kind?.hint}</p>
                </div>
              );
            })}
          </div>

          <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
            {KINDS.map((k) => (
              <button
                key={k.id}
                className="btn"
                style={{ flex: "none" }}
                onClick={() =>
                  setHooks([
                    ...hooks,
                    {
                      id: `new-${Date.now()}-${k.id}`,
                      kind: k.id,
                      url: k.id === "ntfy" ? "https://ntfy.sh" : "",
                      enabled: true,
                      level: "warn",
                    },
                  ])
                }
              >
                + {k.label}
              </button>
            ))}
          </div>

          {hookNote && <NoteLine note={hookNote} />}

          <p className="modal-text">
            Saved with the Save button below. A test sends through what is saved, so save a new one first.
          </p>
        </Card>
      </div>

      <div style={{ marginTop: 16 }}>
        <Card title="Email">
          <Toggle checked={email} onChange={setEmail} label="Also send an email" />
          <p className="modal-text" style={{ marginTop: 6 }}>
            Sent through the mail server set for this console below if there is one, and otherwise through the NAS's own
            mail settings. Only the console's own can report that the NAS has stopped answering.
          </p>

          {email && (
            <>
              <Field
                label="Email me about"
                hint="Everything still shows in the bell — this only limits what is mailed."
              >
                <Select value={emailLevel} onChange={(e) => setEmailLevel(e.target.value as "info")}>
                  <option value="bad">Only problems</option>
                  <option value="warn">Problems and warnings</option>
                  <option value="info">Everything</option>
                </Select>
              </Field>

              <Field label="Recipients" hint="Comma separated.">
                <Input
                  value={recipients}
                  onChange={(e) => setRecipients(e.target.value)}
                  placeholder="you@example.com"
                />
              </Field>
            </>
          )}

          <div style={{ marginTop: 14 }}>
            <Toggle
              checked={digest === "weekly"}
              onChange={(v) => setDigest(v ? "weekly" : "off")}
              label="Weekly health summary"
            />
            <p className="field-hint" style={{ marginTop: 4 }}>
              Once a week, one message with the state of every pool, how full it is, the drives, the last scrub and what
              was noticed since the last summary — so silence means "fine" rather than "not looking". Goes to the same
              recipients and phone channels as everything else.
            </p>
            <button
              className="btn small"
              style={{ marginTop: 8 }}
              disabled={digestNote?.state === "busy"}
              onClick={() => void sendDigestNow()}
            >
              Send one now
            </button>
            {digestNote && <NoteLine note={digestNote} />}
          </div>

          {testing && <NoteLine note={testing} />}
          {error && <ErrorBanner>{error}</ErrorBanner>}
          {savedAt && !error && !busy && (
            <div className="job done" role="status" style={{ marginTop: 12 }}>
              <span className="job-label">✓ Saved.</span>
            </div>
          )}

          <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
            <button
              className="btn primary"
              style={{ flex: "none" }}
              disabled={busy}
              onClick={() => void submit(undefined as void)}
            >
              {busy ? "Saving…" : "Save"}
            </button>
            <button
              className="btn"
              style={{ flex: "none" }}
              disabled={!recipients.trim() || testing?.state === "busy"}
              onClick={() => void sendTest()}
            >
              Send a test
            </button>
          </div>
        </Card>
      </div>

      <div style={{ marginTop: 16 }}>
        <ConsoleMailCard />
      </div>
    </>
  );
}

/** A line of feedback that says, in words and colour, whether it went well. */
interface Note {
  state: "busy" | "ok" | "bad";
  text: string;
}

function NoteLine({ note }: { note: Note }) {
  if (note.state === "bad")
    return (
      <div className="error-banner" role="alert" style={{ marginTop: 12 }}>
        {note.text}
      </div>
    );
  return (
    <div className={note.state === "busy" ? "job" : "job done"} role="status" style={{ marginTop: 12 }}>
      <span className="job-label">
        {note.state === "ok" ? "✓ " : ""}
        {note.text}
      </span>
    </div>
  );
}

/* ----------------------------------------------- the console's own mail server */

interface ConsoleSmtp {
  enabled?: boolean;
  host: string;
  port: number;
  security: "none" | "starttls" | "tls";
  user: string;
  hasPassword: boolean;
  from: string;
  to: string[];
}

const EMPTY_SMTP: ConsoleSmtp = {
  host: "",
  port: 587,
  security: "starttls",
  user: "",
  hasPassword: false,
  from: "",
  to: [],
};

/**
 * A mail server the console talks to itself.
 *
 * Mail used to go only through the NAS's own SMTP settings, which meant the
 * one message that matters most — "the NAS is not answering" — was handed to
 * the NAS that was not answering. With a server set here the console can say
 * so while the outage lasts.
 */
function ConsoleMailCard() {
  const [loaded, setLoaded] = useState<ConsoleSmtp | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [v, setV] = useState<ConsoleSmtp>(EMPTY_SMTP);
  const [to, setTo] = useState("");
  const [password, setPassword] = useState("");
  const [clearPassword, setClearPassword] = useState(false);
  const [note, setNote] = useState<Note | null>(null);

  const read = async () => {
    setLoadError(null);
    try {
      const r = await get<Partial<ConsoleSmtp>>("/api/console/smtp");
      const next = { ...EMPTY_SMTP, ...r, to: Array.isArray(r.to) ? r.to : [] };
      setLoaded(next);
      setV(next);
      setTo(next.to.join(", "));
    } catch (e) {
      // An older server has no such route: say so once rather than showing a
      // form whose Save can only fail.
      if (e instanceof ApiError && e.status === 404) setMissing(true);
      else setLoadError(e instanceof Error ? e.message : String(e));
    }
  };
  useEffect(() => {
    const t = setTimeout(() => void read(), 0);
    return () => clearTimeout(t);
    // Read once, when the tab opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const recipients = () =>
    to
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);

  const payload = () => ({
    // No server named is the console's mail switched off, not a mistake.
    enabled: Boolean(v.host.trim()),
    host: v.host.trim(),
    port: Number(v.port) || 0,
    security: v.security,
    user: v.user.trim(),
    from: v.from.trim(),
    to: recipients(),
    // Absent leaves the saved password alone; null takes it out.
    ...(clearPassword ? { password: null } : password ? { password } : {}),
  });

  const { busy, error, submit } = useSubmit(async () => {
    await put("/api/console/smtp", payload());
    setPassword("");
    setClearPassword(false);
    setNote({ state: "ok", text: "Saved." });
    await read();
  });

  async function test() {
    setNote({ state: "busy", text: "Sending a test…" });
    try {
      // What is on screen, not what was last saved: the point of a test is to
      // find out before saving.
      await post("/api/console/smtp/test", payload());
      setNote({
        state: "ok",
        text: `Sent to ${recipients().join(", ") || "the saved recipients"}. Check the inbox, and the spam folder.`,
      });
    } catch (e) {
      setNote({ state: "bad", text: e instanceof Error ? e.message : String(e) });
    }
  }

  if (missing) return null;

  const set = <K extends keyof ConsoleSmtp>(k: K, value: ConsoleSmtp[K]) => {
    setV((p) => ({ ...p, [k]: value }));
    setNote(null);
  };
  const configured = Boolean(loaded?.host) && loaded?.enabled !== false;

  return (
    <Card title="Mail server for this console">
      <p className="modal-text" style={{ marginTop: 0 }}>
        Optional. With a mail server of its own the console can e-mail you that the NAS has stopped answering while it
        is still down, instead of afterwards. Leave the server empty to keep sending through the NAS.
      </p>
      {loadError && <ErrorBanner>{loadError}</ErrorBanner>}
      {!loaded && !loadError ? (
        <Loading rows={2} />
      ) : (
        <div className="grid" style={{ gap: 13 }}>
          <div className="row">
            <Field label="Server">
              <Input
                value={v.host}
                onChange={(e) => set("host", e.target.value)}
                placeholder="smtp.example.com"
                autoCapitalize="off"
                spellCheck={false}
              />
            </Field>
            <Field label="Port">
              <Input
                type="number"
                min={1}
                max={65535}
                value={String(v.port)}
                onChange={(e) => set("port", Number(e.target.value))}
              />
            </Field>
          </div>

          <Field label="Security" hint="STARTTLS on 587 is the usual choice; TLS on 465 for older servers.">
            <Select
              value={v.security}
              onChange={(e) => {
                const security = e.target.value as ConsoleSmtp["security"];
                // Move the port with it, but only off one of the usual ports.
                const usual = { none: 25, starttls: 587, tls: 465 }[security];
                setV((p) => ({ ...p, security, port: [25, 465, 587].includes(p.port) ? usual : p.port }));
                setNote(null);
              }}
            >
              <option value="starttls">STARTTLS</option>
              <option value="tls">TLS</option>
              <option value="none">None — the password travels in the clear</option>
            </Select>
          </Field>

          <div className="row">
            <Field label="Username" hint="Leave empty if the server takes mail without a login.">
              <Input
                value={v.user}
                onChange={(e) => set("user", e.target.value)}
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
              />
            </Field>
            <Field
              label={loaded?.hasPassword ? "Password (blank keeps the saved one)" : "Password"}
              hint="Stored encrypted and never sent back to the browser. For Gmail and similar, an app password."
            >
              <Input
                type="password"
                value={password}
                disabled={clearPassword}
                onChange={(e) => {
                  setPassword(e.target.value);
                  setNote(null);
                }}
                placeholder={loaded?.hasPassword ? "saved" : ""}
                autoComplete="new-password"
              />
            </Field>
          </div>
          {loaded?.hasPassword && (
            <Toggle checked={clearPassword} onChange={setClearPassword} label="Forget the saved password" />
          )}

          <div className="row">
            <Field label="From address">
              <Input
                type="email"
                value={v.from}
                onChange={(e) => set("from", e.target.value)}
                placeholder="eznas@example.com"
              />
            </Field>
            <Field label="Send to" hint="Comma separated. Empty uses the recipients above.">
              <Input
                value={to}
                onChange={(e) => {
                  setTo(e.target.value);
                  setNote(null);
                }}
                placeholder="you@example.com"
              />
            </Field>
          </div>

          {error && <ErrorBanner>{error}</ErrorBanner>}
          {note && <NoteLine note={note} />}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <button
              className="btn primary"
              style={{ flex: "none" }}
              disabled={busy}
              onClick={() => void submit(undefined as void)}
            >
              {busy ? "Saving…" : "Save"}
            </button>
            <button
              className="btn"
              style={{ flex: "none" }}
              disabled={busy || note?.state === "busy" || !v.host.trim() || !v.from.trim()}
              onClick={() => void test()}
            >
              Send a test
            </button>
            <span className="field-hint">
              {configured ? `In use: ${loaded?.host}:${loaded?.port}` : "Not set — mail goes through the NAS."}
            </span>
          </div>
        </div>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ email */

interface MailCfg {
  fromemail: string;
  fromname: string;
  outgoingserver: string;
  port: number;
  security: string;
  smtp: boolean;
  user: string | null;
  hasPassword: boolean;
}

export function EmailTab() {
  const { data, error, loading, reload } = useResource<MailCfg>("/api/mail", 0);
  const [v, setV] = useState<Partial<MailCfg> & { pass?: string }>({});
  const merged = { ...(data ?? {}), ...v } as MailCfg & { pass?: string };
  const [mailSaved, setMailSaved] = useState(false);

  const {
    busy,
    error: saveErr,
    submit,
  } = useSubmit(async () => {
    await put("/api/mail", merged);
    setV({});
    setMailSaved(true);
    await reload();
  });

  if (loading && !data) return <Loading rows={3} />;

  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setV((p) => ({ ...p, [k]: e.target.value }));

  return (
    <Card title="Outgoing mail (SMTP)">
      {error && <ErrorBanner>{error}</ErrorBanner>}
      <div className="grid" style={{ gap: 13 }}>
        <div className="row">
          <Field label="From address">
            <Input value={merged.fromemail ?? ""} onChange={set("fromemail")} placeholder="truenas@example.com" />
          </Field>
          <Field label="From name">
            <Input value={merged.fromname ?? ""} onChange={set("fromname")} placeholder="TrueNAS" />
          </Field>
        </div>

        <div className="row">
          <Field label="Server">
            <Input value={merged.outgoingserver ?? ""} onChange={set("outgoingserver")} placeholder="smtp.gmail.com" />
          </Field>
          <Field label="Port">
            <Input type="number" value={merged.port ?? 587} onChange={set("port")} />
          </Field>
        </div>

        <Field label="Security" hint="STARTTLS on 587 is the usual choice; SSL on 465 for older servers.">
          <Select value={merged.security ?? "TLS"} onChange={set("security")}>
            <option value="PLAIN">None</option>
            <option value="TLS">STARTTLS</option>
            <option value="SSL">SSL/TLS</option>
          </Select>
        </Field>

        <Toggle
          checked={merged.smtp ?? false}
          onChange={(b) => setV((p) => ({ ...p, smtp: b }))}
          label="The server requires a login"
        />

        {merged.smtp && (
          <div className="row">
            <Field label="Username">
              <Input value={merged.user ?? ""} onChange={set("user")} autoComplete="off" />
            </Field>
            <Field
              label={data?.hasPassword ? "Password (blank keeps the current one)" : "Password"}
              hint="For Gmail and similar this must be an app password, not the account password."
            >
              <Input
                type="password"
                value={v.pass ?? ""}
                onChange={set("pass")}
                placeholder={data?.hasPassword ? "unchanged" : ""}
                autoComplete="new-password"
              />
            </Field>
          </div>
        )}

        {saveErr && <ErrorBanner>{saveErr}</ErrorBanner>}
        {mailSaved && !saveErr && !busy && !Object.keys(v).length && (
          <div className="job done" role="status">
            <span className="job-label">✓ Saved.</span>
          </div>
        )}
        <button
          className="btn primary"
          style={{ flex: "none", alignSelf: "flex-start" }}
          disabled={busy}
          onClick={() => void submit(undefined as void)}
        >
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
    </Card>
  );
}

/* ---------------------------------------------------------------- updates */

interface UpdateInfo {
  currentVersion: string;
  productType: string;
  trains: Array<{ name: string; description: string }>;
  currentTrain: string;
  selectedTrain: string;
  available: {
    status?: string;
    changes?: Array<{ new?: { version?: string } }>;
    release_notes_url?: string;
    error?: string;
  } | null;
  bootEnvironments: Array<{ id: string; active: string; created: unknown }>;
}

export function UpdatesTab() {
  const { data, error, loading, reload } = useResource<UpdateInfo>("/api/update", 0);
  const [jobs, setJobs] = useState<Array<{ id: number; label: string }>>([]);
  const [applying, setApplying] = useState(false);
  const [licensing, setLicensing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [working, setWorking] = useState<"train" | "download" | null>(null);
  const [reboot, setReboot] = useState(true);

  const newVersion = data?.available?.changes?.[0]?.new?.version;
  const upToDate = data?.available?.status === "UNAVAILABLE";

  async function setTrain(train: string) {
    if (working) return;
    setWorking("train");
    setActionError(null);
    setNote(null);
    try {
      await put("/api/update/train", { train });
      setNote(`Switched to ${train}. Checking what that offers…`);
      await reload();
      setNote(`Switched to ${train}.`);
    } catch (e) {
      // The select snaps back to what the NAS still has, and says why.
      setActionError(`The train was not changed: ${e instanceof Error ? e.message : String(e)}`);
      await reload();
    } finally {
      setWorking(null);
    }
  }

  async function download() {
    if (working) return;
    setWorking("download");
    setActionError(null);
    try {
      const { jobId } = await post<{ jobId: number }>("/api/update/download");
      setJobs((j) => [...j, { id: jobId, label: "Downloading the update" }]);
    } catch (e) {
      setActionError(`The download did not start: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setWorking(null);
    }
  }

  if (loading && !data) return <Loading rows={3} />;

  return (
    <>
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {actionError && <ErrorBanner>{actionError}</ErrorBanner>}
      {note && (
        <div className="job done" role="status" style={{ marginBottom: 14 }}>
          <span className="job-label">{note}</span>
        </div>
      )}

      <div className="grid" style={{ gap: 14 }}>
        <Card title="Version">
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <div style={{ flex: 1, minWidth: 220 }}>
              <div className="stat-value" style={{ fontSize: 22 }}>
                {data?.currentVersion}
              </div>
              <div className="stat-foot">
                {data?.productType === "COMMUNITY_EDITION" ? "Community Edition" : data?.productType} · train{" "}
                {data?.currentTrain}
              </div>
            </div>
            {upToDate && <span className="pill ok">up to date</span>}
            {newVersion && <span className="pill warn">{newVersion} available</span>}
            {data?.available?.status === "ERROR" && <span className="pill bad">could not check</span>}
          </div>

          {data?.available?.error && (
            <p className="modal-text" style={{ marginTop: 10 }}>
              {data.available.error}
            </p>
          )}

          {newVersion && (
            <div style={{ display: "flex", gap: 8, marginTop: 14, flexWrap: "wrap" }}>
              <button
                className="btn"
                style={{ flex: "none" }}
                disabled={working !== null}
                onClick={() => void download()}
              >
                {working === "download" ? "Starting…" : "Download only"}
              </button>
              <button className="btn primary" style={{ flex: "none" }} onClick={() => setApplying(true)}>
                Install {newVersion}
              </button>
              {data.available?.release_notes_url && (
                <a
                  className="btn"
                  style={{ flex: "none", textAlign: "center" }}
                  href={data.available.release_notes_url}
                  target="_blank"
                  rel="noreferrer"
                >
                  Release notes ↗
                </a>
              )}
            </div>
          )}
        </Card>

        <Card title="Release train">
          <Field
            label="Train"
            hint="A train is a release series. Moving to a newer one is a major upgrade — read the release notes first, and expect a reboot."
          >
            <Select
              value={data?.selectedTrain ?? ""}
              disabled={working !== null}
              onChange={(e) => void setTrain(e.target.value)}
            >
              {data?.trains.map((t) => (
                <option key={t.name} value={t.name}>
                  {t.description}
                </option>
              ))}
            </Select>
          </Field>
        </Card>

        <Card title="Licence">
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <span style={{ flex: 1, minWidth: 220, fontSize: 13, color: "var(--muted)" }}>
              {data?.productType === "COMMUNITY_EDITION"
                ? "Running Community Edition. An iXsystems licence key unlocks Enterprise features on supported hardware."
                : `Licensed: ${data?.productType}.`}
            </span>
            <button className="btn" style={{ flex: "none" }} onClick={() => setLicensing(true)}>
              Enter a licence key
            </button>
          </div>
        </Card>

        <Card title="Boot environments">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>State</th>
                </tr>
              </thead>
              <tbody>
                {data?.bootEnvironments.map((b) => (
                  <tr key={b.id}>
                    <td className="mono">{b.id}</td>
                    <td>
                      {String(b.active) === "true" || b.active === "NR" ? (
                        <span className="pill ok">active</span>
                      ) : (
                        <span className="pill mute">standby</span>
                      )}
                    </td>
                  </tr>
                ))}
                {!data?.bootEnvironments.length && (
                  <tr>
                    <td colSpan={2}>
                      <Empty>None reported.</Empty>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="modal-text" style={{ marginTop: 10 }}>
            An update creates a new boot environment, so a bad upgrade is undone by booting the previous one rather than
            by reinstalling.
          </p>
        </Card>
      </div>

      {applying && newVersion && (
        <DangerConfirm
          what={`update to ${newVersion}`}
          name={newVersion}
          verb="Install"
          onCancel={() => setApplying(false)}
          onConfirm={async (confirm) => {
            const { jobId } = await post<{ jobId: number }>("/api/update/apply", {
              confirm,
              version: newVersion,
              reboot,
            });
            setJobs((j) => [
              ...j,
              { id: jobId, label: reboot ? `Installing ${newVersion}, then rebooting` : `Installing ${newVersion}` },
            ]);
            if (!reboot)
              setNote(
                `${newVersion} is being installed. The NAS keeps running ${data?.currentVersion ?? "its current version"} until you restart it under Servers → Power.`,
              );
          }}
          extra={
            <>
              <div style={{ marginTop: 12 }}>
                <Toggle checked={reboot} onChange={setReboot} label="Reboot as soon as it is installed" />
              </div>
              <p className="modal-text" style={{ marginTop: 10 }}>
                {reboot
                  ? "Every app and share on this NAS stops while it reboots — usually a few minutes."
                  : "Nothing stops now. The new version only takes effect at the next restart, and until then the NAS runs the version it runs today."}{" "}
                The update is staged into a new boot environment, so the previous version stays bootable if something
                goes wrong.
              </p>
            </>
          }
        />
      )}

      {licensing && (
        <LicenceForm
          onClose={() => setLicensing(false)}
          onSaved={() => {
            setLicensing(false);
            void reload();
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
              onDone={(done) => {
                void reload();
                if (done.state === "SUCCESS")
                  setTimeout(() => setJobs((all) => all.filter((x) => x.id !== j.id)), 8000);
              }}
              onDismiss={() => setJobs((all) => all.filter((x) => x.id !== j.id))}
            />
          ))}
        </div>
      )}
    </>
  );
}

function LicenceForm({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [license, setLicense] = useState("");
  const { busy, error, submit } = useSubmit(async () => {
    await post("/api/update/license", { license });
    onSaved();
  });

  return (
    <Modal
      title="Enter a licence key"
      subtitle="Provided by iXsystems for Enterprise systems."
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || !license.trim()}
            onClick={() => void submit(undefined as void)}
          >
            {busy ? "Applying…" : "Apply"}
          </button>
        </>
      }
    >
      <Field label="Licence key">
        <textarea
          className="input"
          style={{ minHeight: 110, fontFamily: "var(--mono)", fontSize: 12 }}
          value={license}
          onChange={(e) => setLicense(e.target.value)}
          placeholder="Paste the key here"
          spellCheck={false}
          autoComplete="off"
        />
      </Field>
      <p className="modal-text">
        The NAS validates the key against its own hardware. A key issued for different hardware is rejected, and
        Community Edition installs generally cannot be converted this way.
      </p>
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </Modal>
  );
}

export { watchJob, del };
export type { Job };

/* --------------------------------------------------------- updating itself */

interface Release {
  version: string;
  name: string;
  notes: string;
  url: string;
  publishedAt: string | null;
  prerelease: boolean;
}

interface UpdateCheck {
  current: string;
  latest: Release | null;
  updateAvailable: boolean;
  canSelfUpdate: boolean;
  reason: string | null;
}

/**
 * The console's own version, and whatever has been published since.
 *
 * Separate from the TrueNAS updater in the next tab: that one updates the NAS,
 * this one updates the dashboard sitting in front of it, and confusing the two
 * is how somebody reboots a file server expecting a UI refresh.
 */
export function ConsoleUpdateTab() {
  /*
   * `?fresh` once somebody presses "Check again". The server keeps the answer
   * for ten minutes to stay inside GitHub's limit, so without it the button
   * re-read the same cached answer and "checked" nothing.
   */
  const [fresh, setFresh] = useState(0);
  const { data, error, loading, reload } = useResource<UpdateCheck>(
    fresh ? `/api/console/update?fresh=${fresh}` : "/api/console/update",
    0,
  );
  const [log, setLog] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [finished, setFinished] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<Release | null>(null);

  /**
   * The tag as it is published. The check strips the leading "v" for display;
   * `git checkout 1.2.0` then fails, because the tag is `v1.2.0`. The release's
   * own address names the real tag, so that is used when it is there.
   */
  const tagOf = (r: Release): string => {
    const fromUrl = /\/releases\/tag\/([^/?#]+)/.exec(r.url)?.[1];
    return fromUrl ? decodeURIComponent(fromUrl) : `v${r.version}`;
  };

  async function install(release: Release) {
    if (busy) return;
    setConfirming(null);
    setBusy(true);
    setFailed(null);
    setFinished(false);
    setLog("Starting…\n");
    let text = "";
    try {
      const res = await fetch("/api/console/update", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tag: tagOf(release), version: release.version }),
      });
      if (res.status === 401) window.dispatchEvent(new Event("tnui:signed-out"));
      if (!res.ok) {
        // Refused before it began — a viewer, an expired session, a console
        // that cannot update itself. The body is the console's sentence.
        const body = await res.text();
        let message = `The update was refused (${res.status}).`;
        try {
          message = String((JSON.parse(body) as { error?: string }).error ?? message);
        } catch {
          if (body.trim() && !body.trimStart().startsWith("<")) message = body.trim().slice(0, 400);
        }
        throw new Error(message);
      }
      // Streamed, so the log fills in as npm works rather than arriving in one
      // lump after two silent minutes.
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
          setLog(text);
        }
      } else {
        text = await res.text();
        setLog(text);
      }
      // The stream is always a 200; how it went is its last line.
      const failure = /^FAILED:\s*(.*)$/m.exec(text);
      if (failure) setFailed(failure[1] || "The update failed. The log above says where.");
      else if (/^OK\s*$/m.test(text)) setFinished(true);
      else
        setFailed(
          "The update stopped without saying it had finished. The console may be restarting — reload in a minute and check the version.",
        );
      await reload();
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Card title="This console">
        {error && <ErrorBanner>{error}</ErrorBanner>}
        {loading && !data && <Loading rows={2} />}

        {data && (
          <>
            <div className="kv">
              <div>
                <span>Running</span>
                <b>v{data.current}</b>
              </div>
              <div>
                <span>Newest published</span>
                <b>{data.latest ? `v${data.latest.version}` : "none found"}</b>
              </div>
            </div>

            {data.updateAvailable && data.latest ? (
              <>
                <p className="modal-text" style={{ marginTop: 14 }}>
                  <strong>{data.latest.name}</strong> is available
                  {data.latest.publishedAt
                    ? `, published ${new Date(data.latest.publishedAt).toLocaleDateString()}`
                    : ""}
                  .
                </p>
                {data.latest.notes && <pre className="release-notes">{data.latest.notes}</pre>}
                <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                  <button
                    className="btn primary"
                    style={{ flex: "none" }}
                    disabled={busy || !data.canSelfUpdate}
                    onClick={() => setConfirming(data.latest!)}
                  >
                    {busy ? "Updating…" : `Update to v${data.latest.version}`}
                  </button>
                  <a
                    className="btn"
                    style={{ flex: "none", textAlign: "center" }}
                    href={data.latest.url}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Read the release ↗
                  </a>
                </div>
              </>
            ) : (
              <p className="modal-text" style={{ marginTop: 14 }}>
                {data.latest ? "This is the newest release." : "No releases have been published yet."}
              </p>
            )}

            {!data.canSelfUpdate && data.reason && (
              <p className="modal-text" style={{ color: data.updateAvailable ? "var(--warn)" : "var(--muted)" }}>
                {data.reason}
              </p>
            )}

            <div style={{ marginTop: 12 }}>
              <button
                className="btn"
                style={{ flex: "none" }}
                disabled={busy || loading}
                onClick={() => setFresh(Date.now())}
              >
                {loading ? "Checking…" : "Check again"}
              </button>
            </div>
          </>
        )}

        {log && (
          <pre className="release-notes" style={{ marginTop: 14 }} aria-live="polite">
            {log}
          </pre>
        )}
        {failed && <ErrorBanner>The console was not updated. {failed}</ErrorBanner>}
        {finished && (
          <div className="job done" role="status" style={{ marginTop: 12 }}>
            <span className="job-label">✓ Updated. The console restarts now; reload this page in a few seconds.</span>
          </div>
        )}
      </Card>

      {confirming && (
        <Modal
          title={`Update to v${confirming.version}`}
          subtitle="The current build is copied aside first."
          onClose={() => setConfirming(null)}
          footer={
            <>
              <button className="btn" onClick={() => setConfirming(null)}>
                Cancel
              </button>
              <button className="btn primary" onClick={() => void install(confirming)}>
                Update
              </button>
            </>
          }
        >
          <p className="modal-text">
            The console fetches the release, installs its dependencies and rebuilds. It takes a couple of minutes and
            the page will be unresponsive at the end while the service restarts.
          </p>
          <p className="modal-text">
            Your servers, accounts, settings and recycle bins are in <span className="mono">data/</span> and are not
            touched. The build being replaced is kept as <span className="mono">dist.prev</span>.
          </p>
        </Modal>
      )}
    </>
  );
}
