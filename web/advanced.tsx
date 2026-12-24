import { useState } from "react";
import { post, useResource, when } from "./api";
import { Card, Empty, ErrorBanner, Loading, Pill } from "./components";
import { AskFirst } from "./c2-extras";
import { useIsAdmin } from "./role";

/* ------------------------------------------------------------------ alerts */

interface Alert {
  uuid: string;
  level: string;
  text: string;
  at: number;
  klass?: string;
}

export function AlertsPage() {
  const { data, error, loading, reload } = useResource<Alert[]>("/api/alerts", 30_000);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const admin = useIsAdmin();

  async function dismiss(uuid: string) {
    if (busy) return;
    setBusy(uuid);
    setFailed(null);
    try {
      await post(`/api/alerts/${encodeURIComponent(uuid)}/dismiss`);
      await reload();
    } catch (e) {
      // It used to fail in silence: the button came back and so did the alert.
      setFailed(`That alert could not be dismissed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(null);
    }
  }

  const order = ["EMERGENCY", "ALERT", "CRITICAL", "ERROR", "WARNING", "NOTICE", "INFO"];
  const sorted = [...(data ?? [])].sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level) || b.at - a.at);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Alerts</h1>
          <div className="page-sub">{data ? `${data.length} active` : " "}</div>
        </div>
      </div>

      {error && <ErrorBanner>{error}</ErrorBanner>}
      {failed && <ErrorBanner>{failed}</ErrorBanner>}

      <Card>
        {loading && !data ? (
          <Loading rows={3} />
        ) : sorted.length ? (
          <div className="grid" style={{ gap: 0 }}>
            {sorted.map((a) => (
              <div
                key={a.uuid}
                style={{
                  display: "flex",
                  gap: 12,
                  alignItems: "flex-start",
                  padding: "12px 0",
                  borderTop: "1px solid var(--line)",
                }}
              >
                <Pill state={a.level}>{a.level.toLowerCase()}</Pill>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13.5 }}>{a.text}</div>
                  <div className="stat-foot">{when(a.at)}</div>
                </div>
                {admin && (
                  <button
                    className="btn"
                    style={{ flex: "none", padding: "5px 12px" }}
                    disabled={busy !== null}
                    onClick={() => void dismiss(a.uuid)}
                  >
                    {busy === a.uuid ? "Dismissing…" : "Dismiss"}
                  </button>
                )}
              </div>
            ))}
          </div>
        ) : (
          <Empty>Nothing to report.</Empty>
        )}
      </Card>
    </>
  );
}

/* ---------------------------------------------------------------- services */

interface Service {
  service: string;
  state: string;
  enable: boolean;
}

export function ServicesPage() {
  const { data, error, loading, reload } = useResource<Service[]>("/api/services", 20_000);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [stopping, setStopping] = useState<Service | null>(null);
  const admin = useIsAdmin();

  async function act(name: string, action: "start" | "stop" | "restart") {
    if (busy) return;
    setBusy(name);
    setFailed(null);
    try {
      await post(`/api/services/${encodeURIComponent(name)}/${action}`);
      await reload();
    } catch (e) {
      setFailed(`${name} did not ${action}: ${e instanceof Error ? e.message : String(e)}`);
      throw e;
    } finally {
      setBusy(null);
    }
  }

  // Running first: an operator opening this page is nearly always looking for
  // something that should be running and is not.
  const rows = [...(data ?? [])].sort(
    (a, b) => Number(b.state === "RUNNING") - Number(a.state === "RUNNING") || a.service.localeCompare(b.service),
  );

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Services</h1>
          <div className="page-sub">
            {data ? `${data.filter((s) => s.state === "RUNNING").length} of ${data.length} running` : " "}
          </div>
        </div>
      </div>

      {error && <ErrorBanner>{error}</ErrorBanner>}
      {failed && <ErrorBanner>{failed}</ErrorBanner>}

      <Card>
        {loading && !data ? (
          <Loading rows={5} />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Service</th>
                  <th>State</th>
                  <th>On boot</th>
                  <th style={{ width: 230 }} />
                </tr>
              </thead>
              <tbody>
                {rows.map((s) => {
                  const running = s.state === "RUNNING";
                  return (
                    <tr key={s.service}>
                      <td style={{ fontWeight: 600 }}>{s.service}</td>
                      <td>
                        <Pill state={s.state}>{s.state.toLowerCase()}</Pill>
                      </td>
                      <td style={{ color: s.enable ? "var(--muted)" : "var(--faint)" }}>{s.enable ? "yes" : "no"}</td>
                      <td>
                        <div style={{ display: admin ? "flex" : "none", gap: 6, justifyContent: "flex-end" }}>
                          <button
                            className="btn"
                            style={{ flex: "none" }}
                            disabled={busy === s.service || running}
                            onClick={() => void act(s.service, "start").catch(() => undefined)}
                          >
                            Start
                          </button>
                          <button
                            className="btn"
                            style={{ flex: "none" }}
                            disabled={busy === s.service || !running}
                            onClick={() => void act(s.service, "restart").catch(() => undefined)}
                          >
                            Restart
                          </button>
                          <button
                            className="btn danger"
                            style={{ flex: "none" }}
                            disabled={busy === s.service || !running}
                            onClick={() => setStopping(s)}
                          >
                            Stop
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {stopping && (
        <AskFirst
          title={`Stop ${stopping.service}`}
          subtitle="Whatever is using it is cut off at once."
          verb="Stop it"
          danger
          onCancel={() => setStopping(null)}
          onConfirm={() => act(stopping.service, "stop")}
        >
          <p className="modal-text">
            {WHAT_STOPS[stopping.service] ?? "Anything connected through this service loses its connection."}
          </p>
        </AskFirst>
      )}
    </>
  );
}

/** What going without each service means, in terms of who notices. */
const WHAT_STOPS: Record<string, string> = {
  cifs: "Every Windows and Mac share disappears from the network, and open files on them stop saving.",
  nfs: "Every NFS export stops answering. Machines that have one mounted will hang on it rather than be told.",
  ssh: "Nobody can sign in over SSH. If you are relying on SSH to reach this NAS, you will be locked out of that.",
  iscsitarget: "Every iSCSI disk is pulled from the machines using it, as if the cable had been cut.",
  ups: "The NAS stops watching the UPS and will not shut down cleanly when the power goes.",
  smartd: "Drives are no longer checked for early signs of failure.",
  ftp: "FTP connections are dropped and new ones refused.",
  snmp: "Monitoring that reads this NAS over SNMP goes blind.",
};
