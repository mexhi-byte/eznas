import { useCallback, useEffect, useRef, useState } from "react";
import { get, post, put, useResource } from "./api";
import { Card, Empty, ErrorBanner, Loading, Pill } from "./components";
import { Field, Input, Modal, Toggle, useSubmit } from "./ui";
import { AskFirst, useAction } from "./c2-extras";
import { useIsAdmin } from "./role";

/* ---------------------------------------------------------------- network */

interface Alias {
  address: string;
  netmask: number;
  type: string;
}
interface Iface {
  id: string;
  name: string;
  type: string;
  description: string;
  dhcp: boolean;
  mtu: number | null;
  aliases: Alias[];
  linkState: string;
  mac: string;
}
interface Checkin {
  waiting: boolean;
  secondsLeft: number;
  reachable: boolean;
}

interface NetworkData {
  pendingChanges: boolean;
  checkin?: Checkin;
  nasHost?: string;
  reachedVia?: string | null;
  global: {
    hostname: string;
    domain: string;
    ipv4gateway: string;
    nameserver1: string;
    nameserver2: string;
    nameserver3: string;
  };
  interfaces: Iface[];
}

export function NetworkPage() {
  const { data, error, loading, reload } = useResource<NetworkData>("/api/network", 20_000);
  const admin = useIsAdmin();
  const [editing, setEditing] = useState<Iface | null>(null);
  const [editGlobal, setEditGlobal] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const { busy, error: failed, run, setError: setFailed } = useAction();

  /*
   * The countdown belongs to the NAS, so it is read from there.
   *
   * It used to live in this component, set when the apply request answered.
   * Leave the page and it was gone; and if the change moved the address the
   * console uses, the answer never came, so the one case that needs "Keep
   * them" never showed it. `window` is what the console last heard, with the
   * moment it heard it, and a ticking clock fills in between polls.
   */
  const [window_, setWindow] = useState<{ deadline: number; reachable: boolean } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const wasWaiting = useRef(false);

  const pollCheckin = useCallback(async () => {
    try {
      const c = await get<Checkin>("/api/network/checkin");
      if (c.waiting) {
        wasWaiting.current = true;
        setWindow({ deadline: Date.now() + c.secondsLeft * 1000, reachable: c.reachable });
        return;
      }
      setWindow(null);
      if (wasWaiting.current) {
        // A window was open and is not any more, and nobody here closed it.
        // Say what is known, not what is assumed.
        wasWaiting.current = false;
        setNote(
          c.reachable
            ? "The confirmation window closed without a confirmation, so the NAS put the previous settings back. The addresses below are the ones in use now."
            : "The confirmation window has closed and the console cannot reach the NAS yet. It should have put the previous settings back; if it stays unreachable, check it directly.",
        );
        void reload();
      }
    } catch {
      /* the console itself did not answer; the next poll tries again */
    }
  }, [reload]);

  const open = window_ !== null;
  useEffect(() => {
    // Quick while a window is open, slow otherwise — slow still matters, since
    // another tab or TrueNAS itself may have started one.
    const first = setTimeout(() => void pollCheckin(), 0);
    const poll = setInterval(() => void pollCheckin(), open ? 3_000 : 15_000);
    return () => {
      clearTimeout(first);
      clearInterval(poll);
    };
  }, [pollCheckin, open]);
  useEffect(() => {
    if (!open) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [open]);

  const secondsLeft = window_ ? Math.max(0, Math.round((window_.deadline - now) / 1000)) : 0;

  const apply = () =>
    run("apply", async () => {
      setNote(null);
      // Shown at once: the request below may never answer.
      wasWaiting.current = true;
      setWindow({ deadline: Date.now() + 60_000, reachable: true });
      setNow(Date.now());
      try {
        await post<{ checkinTimeout: number }>("/api/network/commit", { timeout: 60 });
      } catch (e) {
        // A refusal from the NAS means nothing was applied. Anything else is
        // settled by the next poll, which asks the console what it knows.
        await pollCheckin();
        throw e;
      }
      await pollCheckin();
    });

  const keep = () =>
    run("keep", async () => {
      await post("/api/network/checkin");
      wasWaiting.current = false;
      setWindow(null);
      setNote("Change confirmed and kept.");
      await reload();
    });

  const revert = (after: string) => async () => {
    await post("/api/network/rollback");
    wasWaiting.current = false;
    setWindow(null);
    setNote(after);
    await reload();
  };

  const via = data?.reachedVia ? data.interfaces.find((i) => i.id === data.reachedVia) : null;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Network</h1>
          <div className="page-sub">Interfaces, addresses and DNS.</div>
        </div>
        {admin && (
          <button className="btn" style={{ flex: "none", padding: "8px 16px" }} onClick={() => setEditGlobal(true)}>
            Hostname & DNS
          </button>
        )}
      </div>

      {error && <ErrorBanner>{error}</ErrorBanner>}
      {failed && <ErrorBanner>{failed}</ErrorBanner>}
      {note && (
        <div className="job done" style={{ marginBottom: 14 }} role="status">
          <span className="job-label">{note}</span>
        </div>
      )}

      {/* The single most dangerous thing in this console: an address change
          applied over the link being changed. The NAS reverts unless someone
          confirms, and this makes that window visible. */}
      {data?.pendingChanges && !window_ && (
        <Card className="">
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <span className="pill warn">unapplied changes</span>
            <span style={{ flex: 1, fontSize: 13, color: "var(--muted)" }}>
              Interface changes are staged but not live. Applying starts a 60-second timer — if you do not confirm, the
              NAS puts the old settings back, so a mistake cannot lock you out.
              {via && (
                <>
                  {" "}
                  <strong>
                    The console reaches this NAS at {data.nasHost}, on {via.id}.
                  </strong>{" "}
                  If that address is among the changes, the console loses the NAS the moment you apply and cannot
                  confirm for you: confirm from TrueNAS at the new address within the minute, or the change is reverted.
                  Afterwards, give the console the new address under Settings.
                </>
              )}
            </span>
            {admin && (
              <>
                <button
                  className="btn primary"
                  style={{ flex: "none" }}
                  disabled={busy !== null}
                  onClick={() => void apply()}
                >
                  {busy === "apply" ? "Applying…" : "Apply"}
                </button>
                <button
                  className="btn"
                  style={{ flex: "none" }}
                  disabled={busy !== null}
                  onClick={() => setDiscarding(true)}
                >
                  Discard
                </button>
              </>
            )}
          </div>
        </Card>
      )}

      {window_ && (
        <Card>
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }} role="status">
            <span className="pill bad">confirm within {secondsLeft}s</span>
            <span style={{ flex: 1, fontSize: 13, color: "var(--muted)" }}>
              {window_.reachable ? (
                "The new settings are live. If this page still works, confirm them. Doing nothing reverts automatically."
              ) : (
                <>
                  <strong>The console cannot reach the NAS at {data?.nasHost || "its saved address"}.</strong> If you
                  moved that address on purpose, open TrueNAS at the new address now and confirm the change there
                  (Network → "Save changes"). Otherwise wait: the NAS puts the old settings back when the timer ends.
                </>
              )}
            </span>
            {admin && (
              <>
                <button
                  className="btn primary"
                  style={{ flex: "none" }}
                  disabled={busy !== null}
                  onClick={() => void keep()}
                >
                  {busy === "keep" ? "Confirming…" : "Keep them"}
                </button>
                <button
                  className="btn danger"
                  style={{ flex: "none" }}
                  disabled={busy !== null}
                  onClick={() => void run("revert", revert("Rolled back to the previous settings."))}
                >
                  {busy === "revert" ? "Reverting…" : "Revert now"}
                </button>
              </>
            )}
          </div>
        </Card>
      )}

      {loading && !data && <Loading rows={3} />}

      <div className="grid two" style={{ marginTop: 14 }}>
        <Card title="Global">
          {data && (
            <table>
              <tbody>
                <Row k="Hostname" v={`${data.global.hostname}${data.global.domain ? "." + data.global.domain : ""}`} />
                <Row k="Gateway" v={data.global.ipv4gateway || "—"} />
                <Row
                  k="DNS"
                  v={
                    [data.global.nameserver1, data.global.nameserver2, data.global.nameserver3]
                      .filter(Boolean)
                      .join(", ") || "—"
                  }
                />
              </tbody>
            </table>
          )}
        </Card>

        <Card title="Interfaces">
          <div className="grid" style={{ gap: 10 }}>
            {data?.interfaces.map((i) => (
              <div key={i.id} style={{ display: "flex", alignItems: "center", gap: 11, flexWrap: "wrap" }}>
                <strong className="mono" style={{ fontSize: 13.5 }}>
                  {i.id}
                </strong>
                <Pill state={i.linkState === "LINK_STATE_UP" ? "ONLINE" : "OFFLINE"}>
                  {i.linkState === "LINK_STATE_UP" ? "up" : "down"}
                </Pill>
                {i.dhcp ? <span className="pill info">DHCP</span> : null}
                {data.reachedVia === i.id ? <span className="pill info">console uses this</span> : null}
                <span style={{ flex: 1, minWidth: 120, color: "var(--muted)", fontSize: 12.5 }} className="mono">
                  {i.aliases.map((a) => `${a.address}/${a.netmask}`).join(", ") || "no address"}
                </span>
                {admin && (
                  <button className="btn" style={{ flex: "none" }} onClick={() => setEditing(i)}>
                    Edit
                  </button>
                )}
              </div>
            ))}
            {!data?.interfaces.length && !loading && <Empty>No interfaces.</Empty>}
          </div>
        </Card>
      </div>

      {editing && (
        <IfaceForm
          iface={editing}
          consoleUsesIt={data?.reachedVia === editing.id ? (data.nasHost ?? null) : null}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void reload();
          }}
        />
      )}
      {editGlobal && data && (
        <GlobalForm
          cfg={data.global}
          onClose={() => setEditGlobal(false)}
          onSaved={() => {
            setEditGlobal(false);
            void reload();
          }}
        />
      )}
      {discarding && (
        <AskFirst
          title="Discard the staged changes"
          subtitle="Every interface change not yet applied is thrown away."
          verb="Discard"
          danger
          onCancel={() => setDiscarding(false)}
          onConfirm={async () => {
            setFailed(null);
            await revert("Staged changes discarded.")();
          }}
        />
      )}
    </>
  );
}

const Row = ({ k, v }: { k: string; v: string }) => (
  <tr>
    <td style={{ color: "var(--muted)", width: 110 }}>{k}</td>
    <td className="mono">{v}</td>
  </tr>
);

function IfaceForm({
  iface,
  consoleUsesIt,
  onClose,
  onSaved,
}: {
  iface: Iface;
  consoleUsesIt: string | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const first = iface.aliases.find((a) => a.type === "INET");
  const others = iface.aliases.filter((a) => a !== first);
  const [dhcp, setDhcp] = useState(iface.dhcp);
  const [address, setAddress] = useState(first?.address ?? "");
  const [netmask, setNetmask] = useState(String(first?.netmask ?? 24));
  const [mtu, setMtu] = useState(iface.mtu ? String(iface.mtu) : "");
  const [description, setDescription] = useState(iface.description ?? "");

  const { busy, error, submit } = useSubmit(async () => {
    // Only what this form edits is sent. The server reads the interface and
    // keeps every other address on it, IPv6 included.
    await put(`/api/network/interfaces/${encodeURIComponent(iface.id)}`, {
      dhcp,
      description,
      mtu: mtu ? Number(mtu) : null,
      primary: dhcp ? null : { address: address.trim(), netmask: Number(netmask) },
    });
    onSaved();
  });
  const keptAfter = dhcp && !iface.dhcp ? others.filter((a) => a.type !== "INET") : others;
  const dropped = others.length - keptAfter.length + (dhcp && !iface.dhcp && first ? 1 : 0);

  return (
    <Modal
      title={`Edit ${iface.id}`}
      subtitle="Changes are staged. Nothing takes effect until you apply them."
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || (!dhcp && !address.trim())}
            onClick={() => void submit(undefined as void)}
          >
            {busy ? "Saving…" : "Stage change"}
          </button>
        </>
      }
    >
      {consoleUsesIt && (
        <div className="error-banner" style={{ marginBottom: 12 }}>
          The console reaches this NAS at {consoleUsesIt}, on this interface. Changing that address from here cannot be
          confirmed from here: the NAS will revert it after a minute unless you confirm in TrueNAS at the new address.
        </div>
      )}
      <Toggle checked={dhcp} onChange={setDhcp} label="Get an address automatically (DHCP)" />

      {!dhcp && (
        <div className="row">
          <Field label="IPv4 address">
            <Input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="192.168.1.10" />
          </Field>
          <Field label="Prefix">
            <Input type="number" min="1" max="32" value={netmask} onChange={(e) => setNetmask(e.target.value)} />
          </Field>
        </div>
      )}
      {keptAfter.length > 0 && (
        <p className="modal-text">
          Also on this interface, and kept as they are:{" "}
          <span className="mono">{keptAfter.map((a) => `${a.address}/${a.netmask}`).join(", ")}</span>. Change those in
          TrueNAS.
        </p>
      )}
      {dropped > 0 && (
        <p className="modal-text">
          Turning DHCP on removes the fixed IPv4 address{dropped > 1 ? "es" : ""} from this interface.
        </p>
      )}

      <div className="row">
        <Field label="MTU" hint="Blank for the default.">
          <Input type="number" value={mtu} onChange={(e) => setMtu(e.target.value)} placeholder="1500" />
        </Field>
        <Field label="Description">
          <Input value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
      </div>

      <p className="modal-text">
        MAC {iface.mac || "unknown"} · {iface.type.toLowerCase()}
      </p>
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </Modal>
  );
}

function GlobalForm({
  cfg,
  onClose,
  onSaved,
}: {
  cfg: NetworkData["global"];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [v, setV] = useState({ ...cfg });
  const { busy, error, submit } = useSubmit(async () => {
    await put("/api/network/global", v);
    onSaved();
  });
  const set = (k: keyof NetworkData["global"]) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setV((prev) => ({ ...prev, [k]: e.target.value }));

  return (
    <Modal
      title="Hostname & DNS"
      onClose={onClose}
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
      <div className="row">
        <Field label="Hostname">
          <Input value={v.hostname} onChange={set("hostname")} />
        </Field>
        <Field label="Domain">
          <Input value={v.domain} onChange={set("domain")} />
        </Field>
      </div>
      <Field label="Default gateway">
        <Input value={v.ipv4gateway} onChange={set("ipv4gateway")} />
      </Field>
      <div className="row">
        <Field label="DNS 1">
          <Input value={v.nameserver1} onChange={set("nameserver1")} />
        </Field>
        <Field label="DNS 2">
          <Input value={v.nameserver2} onChange={set("nameserver2")} />
        </Field>
      </div>
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </Modal>
  );
}

/* --------------------------------------------------------------- terminal */
