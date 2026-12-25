import { useState, type ReactNode } from "react";
import { del, post, put, useResource } from "./api";
import { Card, ErrorBanner } from "./components";
import { DangerConfirm, Field, Input, Modal, useSubmit } from "./ui";

/**
 * Everything the console shows about the credentials it holds: whose key it
 * is, whether the link it travels over is verified, when it runs out, and the
 * lock that keeps all of them sealed until somebody types a passphrase.
 *
 * None of this ever receives a key or a password from the server. It is told
 * about them — "has one", "belongs to root", "expires in nine days".
 */

export interface KeyInfo {
  user: string | null;
  root: boolean;
  fullAdmin: boolean;
  keyId: number | null;
  keyName: string | null;
  expiresAt: number | null;
  checkedAt: number;
}

export interface CredentialFacts {
  id: string;
  name: string;
  insecure?: "plain" | "unpinned" | null;
  keyInfo?: KeyInfo;
}

export interface LockState {
  enabled: boolean;
  locked: boolean;
  wanted: boolean;
  keySource?: string;
  keyWarning: string | null;
}

const DAY = 86_400_000;

/** "expires in 9 days", "expired 2 days ago", or nothing for a key that never does. */
export function expiryText(expiresAt: number | null | undefined, now = Date.now()): string | null {
  if (!expiresAt) return null;
  const days = Math.floor((expiresAt - now) / DAY);
  if (days < 0) return `expired ${-days} day${days === -1 ? "" : "s"} ago`;
  if (days === 0) return "expires today";
  return `expires in ${days} day${days === 1 ? "" : "s"}`;
}

/** The lines under a server's address that say how its key is held and used. */
export function KeyFacts({ conn }: { conn: CredentialFacts }) {
  const info = conn.keyInfo;
  // Read once per mount: a clock read during render would differ between renders.
  const [now] = useState(() => Date.now());
  const expiry = expiryText(info?.expiresAt, now);
  const soon = !!info?.expiresAt && info.expiresAt - now < 14 * DAY;
  return (
    <>
      {conn.insecure === "plain" && (
        <div className="stat-foot" style={{ color: "var(--bad)", marginTop: 4 }} role="status">
          <strong>Not encrypted.</strong> The API key crosses the network in the clear, and TrueNAS revokes a key it
          sees used this way. Change the address to https:// and pin its certificate.
        </div>
      )}
      {conn.insecure === "unpinned" && (
        <div className="stat-foot" style={{ color: "var(--warn)", marginTop: 4 }} role="status">
          <strong>Not verified.</strong> No certificate is pinned, so nothing checks which machine receives the API key.
          Edit this server and pin the certificate.
        </div>
      )}
      {info && (
        <div className="stat-foot" style={{ marginTop: 4 }}>
          {info.user ? (
            <>
              signs in as <span className="mono">{info.user}</span>
            </>
          ) : (
            "the NAS did not say whose key this is"
          )}
          {info.keyName ? ` · key “${info.keyName}”` : ""}
          {expiry ? (
            <span style={soon ? { color: "var(--bad)" } : undefined}> · {expiry}</span>
          ) : (
            info.keyId !== null && " · does not expire"
          )}
        </div>
      )}
      {info?.root && (
        <div className="stat-foot" style={{ color: "var(--warn)", marginTop: 4 }}>
          This is root’s own key. Everything the console does, it does as root; a key for a separate administrator
          account can be withdrawn without touching root.
        </div>
      )}
    </>
  );
}

/** "Replace the key": a new key on the NAS, the old one removed, nothing to paste. */
export function RotateKey({ conn, onDone }: { conn: CredentialFacts; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<{ oldKeyRemoved: boolean; warning?: string } | null>(null);
  return (
    <>
      <button
        className="btn"
        style={{ flex: "none" }}
        onClick={() => setOpen(true)}
        title="Make a new API key on the NAS, switch to it, and delete the old one"
      >
        Replace the key
      </button>
      {open && !result && (
        <DangerConfirm
          what="server’s API key"
          name={conn.name}
          verb="Replace"
          extra={
            <p className="modal-text">
              The console asks the NAS for a new key for the same account, checks that it works, switches to it, and
              only then deletes the old one. If any step fails the current key stays in use. Anything else using the old
              key will stop working.
            </p>
          }
          onCancel={() => setOpen(false)}
          onConfirm={async (confirm) => {
            const r = await post<{ oldKeyRemoved: boolean; warning?: string }>(
              `/api/connections/${encodeURIComponent(conn.id)}/rotate-key`,
              { confirm },
            );
            setResult(r);
            onDone();
          }}
        />
      )}
      {result && (
        <Modal
          title="The key was replaced"
          onClose={() => {
            setResult(null);
            setOpen(false);
          }}
          footer={
            <button
              className="btn primary"
              onClick={() => {
                setResult(null);
                setOpen(false);
              }}
            >
              Done
            </button>
          }
        >
          <p className="modal-text">
            {conn.name} is now reached with a new key.{" "}
            {result.oldKeyRemoved ? "The old one has been deleted from the NAS." : ""}
          </p>
          {result.warning && <ErrorBanner>{result.warning}</ErrorBanner>}
        </Modal>
      )}
    </>
  );
}

/** The passphrase box, wherever it is shown. */
export function UnlockForm({ onUnlocked }: { onUnlocked: () => void }) {
  const [passphrase, setPassphrase] = useState("");
  const { busy, error, submit } = useSubmit(async () => {
    await post("/api/console/unlock", { passphrase });
    setPassphrase("");
    onUnlocked();
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit(undefined as void);
      }}
    >
      <Field label="Passphrase">
        <Input
          type="password"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          autoComplete="off"
          autoFocus
          data-1p-ignore
          data-lpignore="true"
        />
      </Field>
      {error && <ErrorBanner>{error}</ErrorBanner>}
      <button className="btn primary" type="submit" disabled={busy || !passphrase} style={{ marginTop: 10 }}>
        {busy ? "Unlocking…" : "Unlock"}
      </button>
    </form>
  );
}

/**
 * What stands in for the console while it is locked.
 *
 * Wrap the signed-in shell in it: unlocked, it renders its children; locked,
 * an administrator gets the passphrase box and anyone else is told who can
 * help. The server answers 423 on every NAS route in the meantime, so this is
 * the explanation, not the control.
 */
export function LockGate({ admin, children }: { admin: boolean; children: ReactNode }) {
  const { data, reload } = useResource<LockState>("/api/console/lock", 20_000);
  if (!data?.locked) return <>{children}</>;
  return (
    <div className="login-wrap">
      <div className="login-card" role="dialog" aria-label="This console is locked">
        <h1>This console is locked.</h1>
        {admin ? (
          <>
            <p className="modal-text">
              It restarted, and the key that opens its stored NAS credentials is kept only in memory. Enter the
              passphrase to carry on. Until then it cannot reach a NAS, and it sends no notifications.
            </p>
            <UnlockForm onUnlocked={() => window.location.reload()} />
          </>
        ) : (
          <p className="modal-text">
            It restarted and is waiting for an administrator to enter its passphrase. Nothing is wrong with the NAS.
          </p>
        )}
        <button className="btn" style={{ marginTop: 14 }} onClick={() => void reload()}>
          Check again
        </button>
      </div>
    </div>
  );
}

type LockAction = "enable" | "disable" | "change" | "rekey" | null;

/** Settings: how the stored credentials are protected, and the switch for the lock. */
export function CredentialSecurityCard() {
  const { data, error, reload } = useResource<LockState>("/api/console/lock", 30_000);
  const [action, setAction] = useState<LockAction>(null);
  if (!data) return error ? <ErrorBanner>{error}</ErrorBanner> : null;

  const where =
    data.keySource === "keyfile"
      ? "a key file kept outside the data folder (EZNAS_KEY_FILE)"
      : data.keySource === "environment"
        ? "SESSION_SECRET, set in the environment"
        : "a key file the console made, kept beside its data";

  return (
    <Card title="How stored NAS credentials are protected">
      <p className="modal-text" style={{ marginTop: 0 }}>
        API keys and NAS passwords are encrypted (AES-256-GCM, a separate key for every record) and are never sent to a
        browser. The key that opens them is {where}.
      </p>
      {data.keyWarning && <ErrorBanner>{data.keyWarning}</ErrorBanner>}

      {data.locked ? (
        <>
          <p className="modal-text">
            <strong>The console is locked.</strong> Enter the passphrase to reach your servers again.
          </p>
          <UnlockForm onUnlocked={() => void reload()} />
        </>
      ) : data.enabled ? (
        <>
          <p className="modal-text">
            <strong>The lock is on.</strong> Credentials are sealed with a key that exists only in memory. After every
            restart an administrator has to enter the passphrase — and until someone does, the console cannot reach a
            NAS and <strong>no notifications are sent</strong>, including “the NAS is not answering”.
          </p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button className="btn" onClick={() => setAction("change")}>
              Change the passphrase
            </button>
            <button className="btn danger" onClick={() => setAction("disable")}>
              Turn the lock off
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="modal-text">
            <strong>The lock is off.</strong> Anyone who copies both the data folder and the key can read the
            credentials. Turning the lock on seals them with a passphrase that is stored nowhere: a copied disk, backup
            or container is then useless without it. The price: after every restart — an update, a power cut — the
            console stays locked, and <strong>sends no notifications</strong>, until an administrator signs in and types
            the passphrase. There is no way to recover a forgotten one; the servers would have to be added again.
          </p>
          {data.wanted && (
            <ErrorBanner>
              EZNAS_UNLOCK=passphrase is set, but no passphrase has been chosen yet. Turn the lock on to choose one.
            </ErrorBanner>
          )}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button className="btn primary" onClick={() => setAction("enable")}>
              Turn the lock on
            </button>
            <button
              className="btn"
              onClick={() => setAction("rekey")}
              disabled={data.keySource === "environment"}
              title={
                data.keySource === "environment"
                  ? "The key is SESSION_SECRET; change it where it is set"
                  : "Make a new key and re-encrypt everything with it"
              }
            >
              New encryption key
            </button>
          </div>
        </>
      )}

      {action && (
        <LockDialog
          action={action}
          onClose={() => setAction(null)}
          onDone={() => {
            setAction(null);
            void reload();
          }}
        />
      )}
    </Card>
  );
}

function LockDialog({
  action,
  onClose,
  onDone,
}: {
  action: Exclude<LockAction, null>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [again, setAgain] = useState("");
  const [old, setOld] = useState("");
  const [typed, setTyped] = useState("");

  const choosing = action === "enable" || action === "change";
  const mismatch = choosing && again !== "" && again !== passphrase;
  const ready =
    !!currentPassword &&
    (!choosing || (passphrase.length >= 10 && again === passphrase)) &&
    (action !== "change" || !!old) &&
    (action !== "rekey" || typed === "new key");

  const { busy, error, submit } = useSubmit(async () => {
    if (action === "enable") await post("/api/console/lock", { passphrase, currentPassword });
    if (action === "change")
      await put("/api/console/lock", { passphrase: old, newPassphrase: passphrase, currentPassword });
    if (action === "disable") await del("/api/console/lock", { currentPassword });
    if (action === "rekey") {
      await post("/api/console/rekey", { confirm: "new key", currentPassword });
      // The console restarts and every session ends with the old key.
      window.setTimeout(() => window.location.reload(), 4_000);
    }
    onDone();
  });

  const title = {
    enable: "Turn the lock on",
    change: "Change the passphrase",
    disable: "Turn the lock off",
    rekey: "New encryption key",
  }[action];

  return (
    <Modal
      title={title}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className={action === "disable" ? "btn danger" : "btn primary"}
            disabled={busy || !ready}
            onClick={() => void submit(undefined as void)}
          >
            {busy ? "Working…" : title}
          </button>
        </>
      }
    >
      {action === "enable" && (
        <p className="modal-text">
          Write the passphrase down somewhere that is not this machine. It is not stored, cannot be shown again, and
          cannot be reset.
        </p>
      )}
      {action === "disable" && (
        <p className="modal-text">
          Credentials go back to being sealed with the console’s own key, and the console starts without anyone typing
          anything.
        </p>
      )}
      {action === "rekey" && (
        <p className="modal-text">
          A new key is made and every stored secret is encrypted again with it. The console then restarts and everyone
          is signed out. Do this if the key file may have been copied. Back up the new key afterwards.
        </p>
      )}
      {action === "change" && (
        <Field label="Current passphrase">
          <Input type="password" value={old} onChange={(e) => setOld(e.target.value)} autoComplete="off" />
        </Field>
      )}
      {choosing && (
        <>
          <Field
            label={action === "change" ? "New passphrase" : "Passphrase"}
            hint="At least 10 characters. A sentence works well."
          >
            <Input
              type="password"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              autoComplete="off"
            />
          </Field>
          <Field label="The same again">
            <Input type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="off" />
          </Field>
          {mismatch && <p className="login-error">Those two are not the same.</p>}
        </>
      )}
      {action === "rekey" && (
        <Field label="Type “new key” to confirm">
          <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
        </Field>
      )}
      <Field label="Your account password" hint="To show it is you, not just this browser.">
        <Input
          type="password"
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
          autoComplete="current-password"
        />
      </Field>
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </Modal>
  );
}
