import { useState } from "react";
import { bytes, post, useResource } from "./api";
import { Card, Empty, ErrorBanner, Loading } from "./components";
import { DangerConfirm } from "./ui";
import { useJobs } from "./confirm-extras";
import { DiskHealthModal } from "./disk-health";

/* ------------------------------------------------------------------- disks */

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
  /** Which part of a pool it is in — "spare" for a hot spare standing by. */
  role?: string | null;
}

export function DisksPage() {
  const { data, error, loading, reload } = useResource<Disk[]>("/api/disks", 60_000);
  const [scanning, setScanning] = useState(false);
  const [found, setFound] = useState<string | null>(null);
  const [wiping, setWiping] = useState<Disk | null>(null);
  const [inspecting, setInspecting] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const { add: addJob, tray } = useJobs(() => void reload());

  async function rescan() {
    setScanning(true);
    setFound(null);
    setScanError(null);
    try {
      const r = await post<{ unused: Array<{ name: string }> }>("/api/disks/rescan");
      await reload();
      setFound(
        r.unused.length
          ? `${r.unused.length} unused: ${r.unused.map((d) => d.name).join(", ")}`
          : "No unused disks found.",
      );
    } catch (e) {
      // A failure is not a result: it goes in the red banner, not the green box.
      setScanError(`The scan did not finish: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setScanning(false);
    }
  }

  const free = (data ?? []).filter((d) => !d.inUse).length;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Disks</h1>
          <div className="page-sub">
            {data
              ? `${data.length} attached · ${bytes(data.reduce((s, d) => s + d.size, 0))} raw · ${free} unused — double-click a drive for its health`
              : " "}
          </div>
        </div>
        <button
          className="btn"
          style={{ flex: "none", padding: "8px 16px" }}
          onClick={() => void rescan()}
          disabled={scanning}
        >
          {scanning ? "Scanning…" : "Scan for disks"}
        </button>
      </div>

      {found && (
        <div className="job done" style={{ marginBottom: 14 }}>
          <span className="job-label">{found}</span>
        </div>
      )}

      {scanError && <ErrorBanner>{scanError}</ErrorBanner>}
      {error && <ErrorBanner>{error}</ErrorBanner>}

      <Card>
        {loading && !data ? (
          <Loading rows={4} />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Device</th>
                  <th>Model</th>
                  <th>Serial</th>
                  <th>Type</th>
                  <th className="num">Size</th>
                  <th>Pool</th>
                  <th className="num">Temp</th>
                  <th style={{ width: 150 }} />
                </tr>
              </thead>
              <tbody>
                {data?.map((d) => (
                  // Double-click opens the health dialog, which is the fast
                  // path once you know it is there; the Health button is how
                  // anyone finds out, and is the only route from a keyboard.
                  <tr
                    key={d.name}
                    className="clickable"
                    tabIndex={0}
                    onDoubleClick={() => setInspecting(d.name)}
                    onKeyDown={(e) => {
                      // Only when the row itself has the focus. Enter on the
                      // Wipe button inside it bubbles up here too, and used to
                      // open the health dialog on top of the wipe dialog.
                      if (e.key === "Enter" && e.target === e.currentTarget) setInspecting(d.name);
                    }}
                  >
                    <td className="mono" style={{ color: "var(--accent)" }}>
                      {d.name}
                    </td>
                    <td>{d.model || "—"}</td>
                    <td className="mono" style={{ color: "var(--muted)", fontSize: 12 }}>
                      {d.serial || "—"}
                    </td>
                    <td style={{ color: "var(--muted)" }}>
                      {d.type}
                      {d.rpm ? ` · ${d.rpm} rpm` : ""}
                    </td>
                    <td className="num">{bytes(d.size)}</td>
                    <td>
                      {d.inUse ? (
                        <span className="pill info">
                          {d.pool ?? "in use"}
                          {d.role === "spare" ? " · spare" : ""}
                        </span>
                      ) : (
                        <span className="pill mute">unassigned</span>
                      )}
                    </td>
                    <td className="num" style={{ color: tempColour(d.tempC, d.name, d.type) }}>
                      {d.tempC === null ? "—" : `${d.tempC}°C`}
                    </td>
                    <td>
                      <div className="row-actions">
                        <button className="btn" onClick={() => setInspecting(d.name)}>
                          Health
                        </button>
                        {/* Wiping is offered only for disks no pool is using — the
                            NAS would refuse otherwise, and offering it invites the
                            attempt. */}
                        {!d.inUse && (
                          <button className="btn danger" onClick={() => setWiping(d)}>
                            Wipe
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {!data?.length && (
                  <tr>
                    <td colSpan={8}>
                      <Empty>No disks reported.</Empty>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {inspecting && <DiskHealthModal name={inspecting} onClose={() => setInspecting(null)} />}

      {wiping && (
        <DangerConfirm
          what="disk"
          name={wiping.name}
          verb="Wipe"
          onCancel={() => setWiping(null)}
          onConfirm={async (confirm) => {
            const { jobId } = await post<{ jobId: number }>(`/api/disks/${encodeURIComponent(wiping.name)}/wipe`, {
              confirm,
              mode: "QUICK",
            });
            addJob(jobId, `Wiping ${wiping.name}`);
            await reload();
          }}
          extra={
            <p className="modal-text" style={{ marginTop: 10 }}>
              {wiping.model} · {bytes(wiping.size)} · serial {wiping.serial || "unknown"}. Everything on it is
              destroyed.
            </p>
          }
        />
      )}

      {tray}
    </>
  );
}

// Spinning rust is happy under about 40°C and worrying past 50. Flash runs
// hotter by design, NVMe hotter still — the same limits the server's verdict
// uses, so a drive is not red in this column and green in its health dialog.
const tempColour = (t: number | null, name: string, type: string): string => {
  if (t === null) return "var(--muted)";
  const [warn, bad] = /^nvme/i.test(name) ? [65, 75] : type === "SSD" ? [55, 65] : [42, 50];
  return t >= bad ? "var(--bad)" : t >= warn ? "var(--warn)" : "var(--ok)";
};

/* ------------------------------------------------------------------ alerts */
