import { useState, useSyncExternalStore, type ReactNode } from "react";
import { Input, Modal } from "./ui";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * A typed-name confirmation that says what will actually happen.
 *
 * `DangerConfirm` says "This cannot be undone" about everything. Removing a
 * schedule can be undone by making it again; running a download cannot. The
 * sentence under the title is the one place to say which.
 */
export function TypedConfirm({
  title,
  subtitle,
  name,
  verb,
  danger = true,
  onCancel,
  onConfirm,
  children,
}: {
  title: string;
  subtitle?: string;
  name: string;
  verb: string;
  danger?: boolean;
  onCancel: () => void;
  onConfirm: (confirm: string) => Promise<void>;
  children?: ReactNode;
}) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function go() {
    if (busy || typed !== name) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(typed);
      onCancel();
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  }

  return (
    <Modal
      title={title}
      subtitle={subtitle}
      onClose={onCancel}
      busy={busy}
      footer={
        <>
          <button className="btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button
            className={`btn ${danger ? "danger-solid" : "primary"}`}
            disabled={typed !== name || busy}
            onClick={() => void go()}
          >
            {busy ? "Working…" : verb}
          </button>
        </>
      }
    >
      {children}
      <p className="modal-text">
        Type <strong className="mono">{name}</strong> to confirm.
      </p>
      <Input
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && void go()}
        placeholder={name}
        aria-label={`Type ${name} to confirm`}
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        autoFocus
      />
      {error && (
        <div className="error-banner" role="alert" style={{ marginTop: 14, marginBottom: 0 }}>
          {error}
        </div>
      )}
    </Modal>
  );
}

/** A plain are-you-sure, for things that are disruptive but put right in a click. */
export function AskFirst({
  title,
  subtitle,
  verb,
  danger,
  onCancel,
  onConfirm,
  children,
}: {
  title: string;
  subtitle?: string;
  verb: string;
  danger?: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
  children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function go() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onCancel();
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  }

  return (
    <Modal
      title={title}
      subtitle={subtitle}
      onClose={onCancel}
      busy={busy}
      footer={
        <>
          <button className="btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button className={`btn ${danger ? "danger-solid" : "primary"}`} disabled={busy} onClick={() => void go()}>
            {busy ? "Working…" : verb}
          </button>
        </>
      }
    >
      {children}
      {error && (
        <div className="error-banner" role="alert" style={{ marginTop: 14, marginBottom: 0 }}>
          {error}
        </div>
      )}
    </Modal>
  );
}

/** One action at a time, with its failure kept on screen. */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(key: string, fn: () => Promise<unknown>): Promise<boolean> {
    if (busy) return false;
    setBusy(key);
    setError(null);
    try {
      await fn();
      return true;
    } catch (e) {
      setError(messageOf(e));
      return false;
    } finally {
      setBusy(null);
    }
  }

  return { busy, error, run, setError };
}

/** A link target from the NAS or a catalog, only if it is a web address. */
export function httpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------ tracked jobs */

/**
 * Long jobs that outlive the page that started them.
 *
 * An install takes minutes, and the natural thing to do while it runs is go
 * and look at Installed. The progress row lived in the catalog page's state,
 * so it went with the page, and an install that then failed was never
 * mentioned again. These are kept for the tab's lifetime instead, and shown
 * by whichever page is open.
 */
export interface TrackedJob {
  id: number;
  label: string;
}

const STORE = "tnui:tracked-jobs";
let tracked: TrackedJob[] = (() => {
  try {
    const raw = JSON.parse(sessionStorage.getItem(STORE) ?? "[]") as unknown;
    return Array.isArray(raw)
      ? raw.filter((j): j is TrackedJob => typeof j?.id === "number" && typeof j?.label === "string")
      : [];
  } catch {
    return [];
  }
})();
const listeners = new Set<() => void>();

function setTracked(next: TrackedJob[]): void {
  tracked = next;
  try {
    sessionStorage.setItem(STORE, JSON.stringify(next));
  } catch {
    /* private mode: kept in memory only */
  }
  for (const l of listeners) l();
}

export function trackJob(id: number, label: string): void {
  if (!tracked.some((j) => j.id === id)) setTracked([...tracked, { id, label }]);
}
export function untrackJob(id: number): void {
  setTracked(tracked.filter((j) => j.id !== id));
}
const subscribeTracked = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const useTrackedJobs = (): TrackedJob[] =>
  useSyncExternalStore(
    subscribeTracked,
    () => tracked,
    () => tracked,
  );
