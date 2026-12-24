import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { watchJob, type Job } from "./api";

/*
 * Every open dialog, oldest first. Only the last one answers Escape and holds
 * the focus: each dialog used to listen on the window by itself, so one Escape
 * closed a confirmation and the form underneath it together.
 */
const openDialogs: symbol[] = [];

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Modal({
  title,
  subtitle,
  onClose,
  children,
  footer,
  wide,
  busy,
  locked,
}: {
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  /** A request is in flight: Escape, the scrim and ✕ wait for its answer. */
  busy?: boolean;
  /** Not to be dismissed by accident: only a button inside closes it. */
  locked?: boolean;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  // Read through refs so the listener below is attached once per dialog, not
  // once per render of a parent that passes a new closure every time.
  const closeRef = useRef(onClose);
  const heldRef = useRef(Boolean(busy || locked));
  useEffect(() => {
    closeRef.current = onClose;
    heldRef.current = Boolean(busy || locked);
  });

  useEffect(() => {
    const me = Symbol("dialog");
    openDialogs.push(me);
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const isTop = () => openDialogs[openDialogs.length - 1] === me;

    // Focus moves into the dialog unless something inside asked for it already.
    const el = box.current;
    if (el && !el.contains(document.activeElement)) {
      const first = el.querySelector<HTMLElement>(".modal-body " + FOCUSABLE.split(", ").join(", .modal-body "));
      (first ?? el).focus();
    }

    const onKey = (e: KeyboardEvent) => {
      if (!isTop()) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        if (!heldRef.current) closeRef.current();
        return;
      }
      if (e.key !== "Tab" || !box.current) return;
      const items = Array.from(box.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (n) => n.offsetParent !== null || n === document.activeElement,
      );
      if (!items.length) {
        e.preventDefault();
        box.current.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const at = document.activeElement;
      if (!box.current.contains(at)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && (at === first || at === box.current)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && at === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    // Prevent the page behind from scrolling under the dialog.
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      const i = openDialogs.indexOf(me);
      if (i >= 0) openDialogs.splice(i, 1);
      if (!openDialogs.length) document.body.style.overflow = prev === "hidden" ? "" : prev;
      // Back to whatever opened it, if that is still on the page.
      if (opener && document.contains(opener)) opener.focus();
    };
  }, []);

  const held = Boolean(busy || locked);

  return (
    <div className="modal-scrim" onMouseDown={(e) => e.target === e.currentTarget && !held && onClose()}>
      <div
        ref={box}
        className="modal"
        style={wide ? { maxWidth: 760 } : undefined}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy || undefined}
        tabIndex={-1}
      >
        <div className="modal-head">
          <div>
            <h2 id={titleId}>{title}</h2>
            {subtitle && <p className="modal-sub">{subtitle}</p>}
          </div>
          {!locked && (
            <button className="icon-btn" onClick={onClose} aria-label="Close" disabled={busy}>
              ✕
            </button>
          )}
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input className="input" {...props} />;
}

export function Select({ children, ...props }: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select className="input" {...props}>
      {children}
    </select>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
}) {
  return (
    <label className="toggle">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
    </label>
  );
}

/**
 * Confirmation for something that cannot be undone.
 *
 * The operator types the name. A yes/no dialog is muscle memory by the third
 * time and stops being a decision; typing "tank14" is not something anyone does
 * while thinking about something else.
 */
export function DangerConfirm({
  what,
  name,
  verb,
  onCancel,
  onConfirm,
  extra,
}: {
  what: string;
  name: string;
  verb: string;
  onCancel: () => void;
  onConfirm: (confirm: string) => Promise<void>;
  extra?: ReactNode;
}) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function go() {
    // A double-click, or Enter held down, is still one request.
    if (busy || typed !== name) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(typed);
      onCancel();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`${verb} ${what}`}
      subtitle="This cannot be undone."
      onClose={onCancel}
      busy={busy}
      footer={
        <>
          <button className="btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button className="btn danger-solid" disabled={typed !== name || busy} onClick={() => void go()}>
            {busy ? "Working…" : verb}
          </button>
        </>
      }
    >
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
      {extra}
      {error && (
        <div className="error-banner" role="alert" style={{ marginTop: 14, marginBottom: 0 }}>
          {error}
        </div>
      )}
    </Modal>
  );
}

/**
 * Follows a NAS job and reports where it got to.
 *
 * `onDone` fires for every ending, failures included, and callers used to
 * remove the row a few seconds later either way — so a failed job said why for
 * six seconds and then was gone. A failure now stays on screen after the
 * caller drops it, until the operator dismisses it (`onDismiss` is told when).
 * Pass `keepFailure={false}` for the old behaviour.
 */
const keptFailures = new Map<number, { label: string; error: string }>();

export function JobProgress({
  jobId,
  label,
  onDone,
  onDismiss,
  keepFailure = true,
}: {
  jobId: number;
  label: string;
  onDone?: (j: Job) => void;
  onDismiss?: () => void;
  keepFailure?: boolean;
}) {
  const [job, setJob] = useState<Job | null>(null);
  const failure = useRef<{ label: string; error: string } | null>(null);
  const onDoneRef = useRef(onDone);
  useEffect(() => {
    onDoneRef.current = onDone;
  });

  useEffect(() => {
    const stop = watchJob(jobId, (j) => {
      setJob(j);
      if (["SUCCESS", "FAILED", "ABORTED"].includes(j.state)) {
        if (j.state !== "SUCCESS" && keepFailure) {
          failure.current = { label, error: j.error ?? "The NAS did not say why." };
        }
        onDoneRef.current?.(j);
      }
    });
    return () => {
      stop();
      // The row is going away with a failure nobody dismissed: hand it to the
      // shell's list, so it outlives the page's timer and the page itself.
      if (failure.current) {
        keptFailures.set(jobId, failure.current);
        failure.current = null;
        window.dispatchEvent(new Event("tnui:job-failed"));
      }
    };
    // label and keepFailure are read once, when the job ends.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId]);

  if (!job)
    return (
      <div className="job" role="status">
        <span className="job-label">{label}</span>
        <span className="job-state">starting…</span>
      </div>
    );

  const pct = job.progress?.percent ?? 0;
  const done = job.state === "SUCCESS";
  const failed = job.state === "FAILED" || job.state === "ABORTED";

  return (
    <div className={`job ${failed ? "failed" : done ? "done" : ""}`} role={failed ? "alert" : "status"}>
      <div className="job-top">
        <span className="job-label">{label}</span>
        <span className="job-state">
          {done ? "✓ done" : failed ? "✕ failed" : `${pct.toFixed(0)}%`}
          {failed && onDismiss && (
            <button
              className="btn small"
              style={{ marginLeft: 10 }}
              onClick={() => {
                failure.current = null;
                onDismiss();
              }}
            >
              Dismiss
            </button>
          )}
        </span>
      </div>
      {!done && !failed && (
        <div className="bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
          <i style={{ width: `${Math.max(3, pct)}%` }} />
        </div>
      )}
      {job.progress?.description && !done && !failed && <div className="job-desc">{job.progress.description}</div>}
      {failed && <div className="job-desc job-error">{job.error ?? "The NAS did not say why."}</div>}
    </div>
  );
}

/**
 * Failed jobs that the page which started them has stopped showing.
 *
 * Mounted once, in the shell. A page drops its job row on a timer or is left
 * altogether; what failed is listed here until somebody has read it.
 */
export function FailedJobs() {
  const [, bump] = useState(0);
  useEffect(() => {
    const on = () => bump((n) => n + 1);
    window.addEventListener("tnui:job-failed", on);
    return () => window.removeEventListener("tnui:job-failed", on);
  }, []);
  if (!keptFailures.size) return null;
  return (
    <div className="failed-jobs" role="alert">
      {[...keptFailures.entries()].map(([id, f]) => (
        <div className="job failed" key={id}>
          <div className="job-top">
            <span className="job-label">{f.label}</span>
            <span className="job-state">
              ✕ failed
              <button
                className="btn small"
                style={{ marginLeft: 10 }}
                onClick={() => {
                  keptFailures.delete(id);
                  bump((n) => n + 1);
                }}
              >
                Dismiss
              </button>
            </span>
          </div>
          <div className="job-desc job-error">{f.error}</div>
        </div>
      ))}
    </div>
  );
}

/** A tiny helper for forms that submit once and report their own failure. */
export function useSubmit<T>(fn: (v: T) => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const running = useRef(false);

  async function submit(value: T): Promise<boolean> {
    // The button is disabled a render later; a double-click arrives before it.
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      await fn(value);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return { busy, error, submit, setError };
}

/**
 * Sub-navigation within a page.
 *
 * The sidebar used to carry every screen, which made the first decision on
 * arrival a choice between thirteen things. Related screens now sit behind one
 * sidebar entry and switch here instead.
 */
export function Tabs<T extends string>({
  tabs,
  active,
  onChange,
}: {
  tabs: ReadonlyArray<{ id: T; label: string; badge?: number }>;
  active: T;
  onChange: (id: T) => void;
}) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => (
        <button
          key={t.id}
          role="tab"
          aria-selected={active === t.id}
          className={`tab ${active === t.id ? "on" : ""}`}
          onClick={() => onChange(t.id)}
        >
          {t.label}
          {t.badge ? <span className="tab-badge">{t.badge}</span> : null}
        </button>
      ))}
    </div>
  );
}
