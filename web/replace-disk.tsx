import { useState } from "react";
import { bytes, post, useResource, when } from "./api";
import { ErrorBanner, Loading } from "./components";
import { Input, JobProgress, Modal, Select, Toggle } from "./ui";

interface Faulted {
  guid: string | null;
  device: string | null;
  status: string;
  role: string;
  vdev: string;
  model: string | null;
  serial: string | null;
  size: number | null;
  /**
   * What the console last saw behind this member, when the NAS can no longer
   * read it. Remembered, so it is always shown as such.
   */
  lastSeen?: { device: string; model: string; serial: string; size: number; at: number } | null;
  /** What the server expects typed back before it acts on this member. */
  confirmWith: string;
}

interface Spare {
  name: string;
  model: string | null;
  serial: string | null;
  size: number;
  type: string | null;
  /** What is on the drive already, in words, or null for a blank one. */
  previous: string | null;
}

interface Identify {
  pool: string;
  status: string;
  faulted: Faulted[];
  spare: Spare[];
}

type Step = "identify" | "offline" | "swap" | "replace" | "running";

/**
 * Replacing a failed drive without a checklist.
 *
 * The native flow spreads this over four screens, and the step that goes wrong
 * is choosing which disk: the dead member is named by a ZFS guid and the new
 * one by a device name, and nothing on screen connects either to the drive you
 * can physically see. Offlining the wrong one, in a pool that is already
 * degraded, is how a recoverable failure becomes a lost pool.
 *
 * So this leads with the serial number to look for. The one thing it does ask
 * to be typed is that serial — read off the drive in your hand — because the
 * confirmation used to be filled in by this dialog itself, which made taking a
 * member offline a single click on whatever happened to be first in the list.
 */
export function ReplaceDiskWizard({
  pool,
  onClose,
  onJob,
}: {
  pool: string;
  onClose: () => void;
  onJob: (jobId: number, label: string) => void;
}) {
  const { data, error, loading } = useResource<Identify>(`/api/pools/${encodeURIComponent(pool)}/replace/identify`, 0);
  const [step, setStep] = useState<Step>("identify");
  const [target, setTarget] = useState<Faulted | null>(null);
  const [chosen, setChosen] = useState<string>("");
  const [spare, setSpare] = useState<Spare[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [job, setJob] = useState<number | null>(null);

  const [typed, setTyped] = useState("");
  const [typedNew, setTypedNew] = useState("");
  const [force, setForce] = useState(false);

  const faulted = data?.faulted ?? [];
  // With one failed member there is nothing to choose; with several, nothing
  // is chosen until somebody chooses.
  const picked = target ?? (faulted.length === 1 ? faulted[0] : null);
  const alreadyOffline = picked?.status === "OFFLINE";
  // A member the NAS cannot read is described by what the console remembers
  // of it — the serial above all, since that is what is printed on the drive.
  const seen = picked?.lastSeen ?? null;
  const serial = picked?.serial ?? (seen?.serial || null);
  const size = picked?.size ?? (seen?.size || null);
  const newDrive = spare.find((d) => d.name === chosen) ?? null;
  const newConfirm = newDrive ? newDrive.serial || newDrive.name : "";

  async function act<T>(fn: () => Promise<T>): Promise<T | null> {
    setBusy(true);
    setFailed(null);
    try {
      return await fn();
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function offline() {
    if (!picked?.guid) return;
    const r = await act(() =>
      post(`/api/pools/${encodeURIComponent(pool)}/replace/offline`, { label: picked.guid, confirm: typed.trim() }),
    );
    if (r) setStep("swap");
  }

  async function scan() {
    const r = await act(() => post<{ spare: Spare[] }>(`/api/pools/${encodeURIComponent(pool)}/replace/scan`));
    if (r) {
      setSpare(r.spare);
      // Nothing preselected: the first unused drive on the list is not
      // necessarily the one that was just put in.
      setChosen(r.spare.length === 1 ? r.spare[0].name : "");
      setTypedNew("");
      setForce(false);
      setStep("replace");
    }
  }

  async function replace() {
    if (!picked?.guid || !chosen) return;
    const r = await act(() =>
      post<{ jobId: number }>(`/api/pools/${encodeURIComponent(pool)}/replace/replace`, {
        label: picked.guid,
        disk: chosen,
        confirm: typedNew.trim(),
        force,
      }),
    );
    if (r) {
      setJob(r.jobId);
      setStep("running");
      onJob(r.jobId, `Rebuilding ${pool} onto ${chosen}`);
    }
  }

  const titles: Record<Step, string> = {
    identify: "Which drive failed",
    offline: "Take it out of the pool",
    swap: "Swap the drive",
    replace: "Rebuild onto the new drive",
    running: "Rebuilding",
  };

  return (
    <Modal
      title={titles[step]}
      subtitle={`${pool}${data ? ` · ${data.status.toLowerCase()}` : ""}`}
      onClose={onClose}
      wide
      footer={
        step === "identify" ? (
          <>
            <button className="btn" onClick={onClose}>
              Cancel
            </button>
            {alreadyOffline ? (
              // Offlined on an earlier visit. Carry on from where that left off.
              <button className="btn primary" disabled={busy} onClick={() => setStep("swap")}>
                It is already offline — continue
              </button>
            ) : (
              <button
                className="btn danger-solid"
                disabled={!picked?.guid || busy || typed.trim() !== picked.confirmWith}
                onClick={() => void offline()}
              >
                {busy ? "Working…" : "Take this drive offline"}
              </button>
            )}
          </>
        ) : step === "swap" ? (
          <>
            <button className="btn" onClick={onClose}>
              Finish later
            </button>
            <button className="btn primary" disabled={busy} onClick={() => void scan()}>
              {busy ? "Scanning…" : "I have swapped it — scan"}
            </button>
          </>
        ) : step === "replace" ? (
          <>
            <button className="btn" onClick={() => setStep("swap")}>
              Back
            </button>
            <button
              className="btn danger-solid"
              disabled={!newDrive || busy || typedNew.trim() !== newConfirm || (!!newDrive.previous && !force)}
              onClick={() => void replace()}
            >
              {busy ? "Starting…" : "Erase it and start rebuilding"}
            </button>
          </>
        ) : (
          <button className="btn primary" onClick={onClose}>
            Close
          </button>
        )
      }
    >
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {failed && <ErrorBanner>{failed}</ErrorBanner>}
      {loading && !data && <Loading rows={3} />}

      <ol className="wizard-steps">
        {(["identify", "swap", "replace"] as const).map((s, i) => (
          <li key={s} className={step === s || (step === "running" && s === "replace") ? "on" : ""}>
            <span>{i + 1}</span>
            {s === "identify" ? "Find it" : s === "swap" ? "Swap it" : "Rebuild"}
          </li>
        ))}
      </ol>

      {step === "identify" &&
        data &&
        (faulted.length === 0 ? (
          <p className="modal-text">
            Every drive in {pool} is reporting as online, so there is nothing to replace. If you are replacing a drive
            that is failing but has not been marked faulted yet, do it from the NAS's own interface — this wizard
            deliberately only touches members ZFS has already given up on.
          </p>
        ) : (
          <>
            <p className="modal-text" style={{ marginTop: 0 }}>
              {faulted.length === 1 ? "This member has failed." : "Choose the member to replace."}
            </p>

            {faulted.length > 1 && (
              <Select
                value={picked?.guid ?? ""}
                onChange={(e) => {
                  setTarget(faulted.find((f) => f.guid === e.target.value) ?? null);
                  setTyped("");
                }}
              >
                <option value="">Choose a member…</option>
                {faulted.map((f) => (
                  <option key={f.guid} value={f.guid ?? ""}>
                    {f.device ?? (f.lastSeen ? `last seen as ${f.lastSeen.device}` : "missing device")} —{" "}
                    {f.status.toLowerCase()}
                  </option>
                ))}
              </Select>
            )}

            {picked && (
              <div className="failed-disk">
                <div className="failed-disk-head">
                  <span className="pill bad">{picked.status.toLowerCase()}</span>
                  <strong>
                    {picked.device ?? (seen ? `no longer visible · last seen as ${seen.device}` : "no longer visible")}
                  </strong>
                </div>
                <div className="kv" style={{ marginTop: 12 }}>
                  <div>
                    <span>Serial to look for</span>
                    <b className="mono">{serial ?? "unknown"}</b>
                  </div>
                  <div>
                    <span>Model</span>
                    <b>{picked.model ?? (seen?.model || "unknown")}</b>
                  </div>
                  <div>
                    <span>Size</span>
                    <b>{size ? bytes(size) : "unknown"}</b>
                  </div>
                  <div>
                    <span>In</span>
                    <b>
                      {picked.vdev.toLowerCase()} ({picked.role})
                    </b>
                  </div>
                </div>
                {!picked.serial && seen && (
                  <p className="modal-text" style={{ color: "var(--warn)" }}>
                    The NAS can no longer read this drive. The serial, model and size above are what this console last
                    saw behind this member, as <strong className="mono">{seen.device}</strong>, {when(seen.at)} —
                    remembered, not read from the drive now. Check the serial against the label before pulling it.
                  </p>
                )}
                {!serial && (
                  <p className="modal-text" style={{ color: "var(--warn)" }}>
                    The NAS can no longer read this drive, so it cannot tell you the serial. Match it by which bay is
                    empty in the map, or by the serials of the drives that <em>are</em> still reporting.
                  </p>
                )}
              </div>
            )}

            {picked && alreadyOffline && (
              <p className="modal-text">
                This member is already offline, so it is safe to pull. Continue to swap it and rebuild.
              </p>
            )}
            {picked && !alreadyOffline && (
              <>
                <p className="modal-text">
                  Taking it offline tells ZFS to stop using it, so it can be unplugged safely. The pool keeps running on
                  the remaining members, with no redundancy left until the rebuild finishes.
                </p>
                <p className="modal-text">
                  Type <strong className="mono">{picked.confirmWith}</strong> to confirm it is this drive.
                </p>
                <Input
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  placeholder={picked.confirmWith}
                  autoComplete="off"
                />
              </>
            )}
          </>
        ))}

      {step === "swap" && (
        <>
          <p className="modal-text" style={{ marginTop: 0 }}>
            <strong>{picked?.device ?? "The drive"}</strong> is offline and safe to remove.
          </p>
          <ol className="plain-steps">
            <li>
              Find the drive with serial <strong className="mono">{serial ?? "unknown"}</strong>
              {!picked?.serial && seen ? " (as last seen)" : ""} and pull it.
            </li>
            <li>Put the new drive in the same bay. It should be at least {size ? bytes(size) : "the same size"}.</li>
            <li>Come back here and scan.</li>
          </ol>
          <p className="modal-text">
            There is no rush — the pool is running degraded and will wait. Closing this window does not undo anything.
          </p>
        </>
      )}

      {step === "replace" && (
        <>
          {spare.length === 0 ? (
            <>
              <p className="modal-text" style={{ marginTop: 0, color: "var(--warn)" }}>
                No unused drive was found. If you have just plugged one in, give it a few seconds and scan again — and
                check that it is not still carrying an old pool, which would make the NAS treat it as in use.
              </p>
              <button className="btn" style={{ flex: "none" }} disabled={busy} onClick={() => void scan()}>
                Scan again
              </button>
            </>
          ) : (
            <>
              <p className="modal-text" style={{ marginTop: 0 }}>
                Found {spare.length} unused drive{spare.length === 1 ? "" : "s"}. The one you pick is written over
                completely.
              </p>
              <Select
                value={chosen}
                onChange={(e) => {
                  setChosen(e.target.value);
                  setTypedNew("");
                  setForce(false);
                }}
              >
                <option value="">Choose the new drive…</option>
                {spare.map((d) => (
                  <option key={d.name} value={d.name}>
                    {d.name} — {d.model || "unknown"} · {bytes(d.size)} · serial {d.serial || "unknown"}
                  </option>
                ))}
              </Select>
              {size && newDrive && newDrive.size < size && (
                <p className="modal-text" style={{ color: "var(--bad)" }}>
                  That drive is smaller than the one it replaces. ZFS will refuse.
                </p>
              )}
              {newDrive?.previous && (
                <div style={{ margin: "10px 0" }}>
                  <p className="modal-text" style={{ color: "var(--bad)", marginTop: 0 }}>
                    This drive is not empty. {newDrive.previous}
                  </p>
                  <Toggle checked={force} onChange={setForce} label="Erase what is on it and use it anyway" />
                </div>
              )}
              {newDrive && (
                <>
                  <p className="modal-text">
                    Type <strong className="mono">{newConfirm}</strong>
                    {newDrive.serial ? ", the serial printed on the new drive," : ""} to confirm.
                  </p>
                  <Input
                    value={typedNew}
                    onChange={(e) => setTypedNew(e.target.value)}
                    placeholder={newConfirm}
                    autoComplete="off"
                  />
                </>
              )}
              <p className="modal-text">
                Rebuilding copies everything the failed drive held back onto the new one from the other members. It
                takes hours on a full pool and the pool stays usable throughout, just slower.
              </p>
            </>
          )}
        </>
      )}

      {step === "running" && job && (
        <>
          <JobProgress jobId={job} label={`Rebuilding onto ${chosen}`} />
          <p className="modal-text">
            You can close this. The rebuild carries on, and the drive array map shows its progress.
          </p>
        </>
      )}
    </Modal>
  );
}
