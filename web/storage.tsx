import { useEffect, useMemo, useState } from "react";
import { bytes, del, get, level, post, useResource, when } from "./api";
import { Bar, Card, Empty, ErrorBanner, Loading, Pill } from "./components";
import { DangerConfirm, Field, Input, Modal, Select, Toggle, useSubmit } from "./ui";
import { forecastLine, useJobs, type PoolForecast } from "./confirm-extras";

/* ------------------------------------------------------------------- pools */

export interface PoolSummary {
  name: string;
  status: string;
  healthy: boolean;
  size: number;
  allocated: number;
  free: number;
  fragmentation?: string;
  vdevs: Array<{ type: string; status?: string; disks: Array<{ disk: string; status?: string }> }>;
  cache: string[];
  log: string[];
  spare: string[];
  scan: { function?: string; state?: string; percentage?: number; endedAt?: number } | null;
}

/** A labelled number with a note under it, used all over the pool cards. */
function Glance({ label, value, sub, bad }: { label: string; value: string; sub: string; bad?: boolean }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value" style={bad ? { color: "var(--bad)" } : undefined}>
        {value}
      </span>
      <span className="stat-foot">{sub}</span>
    </div>
  );
}

export function StoragePage() {
  const { data, error, loading, reload } = useResource<PoolSummary[]>("/api/pools", 30_000);
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [exporting, setExporting] = useState<PoolSummary | null>(null);
  // Slow-moving, so asked for rarely; absent is fine and simply shows nothing.
  const { data: forecasts } = useResource<PoolForecast[]>("/api/storage/forecast", 600_000);
  const [cascade, setCascade] = useState(false);
  const [scrubbing, setScrubbing] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const { add: addJob, tray } = useJobs(() => void reload());

  async function scrub(name: string) {
    if (scrubbing) return;
    setScrubbing(name);
    setActionError(null);
    try {
      const { jobId } = await post<{ jobId: number }>(`/api/pools/${encodeURIComponent(name)}/scrub`);
      addJob(jobId, `Scrubbing ${name}`);
    } catch (e) {
      setActionError(`Could not start a scrub of ${name}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setScrubbing(null);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Pools</h1>
          <div className="page-sub">How the drives are grouped, and when each group was last checked.</div>
        </div>
        <div style={{ display: "flex", gap: 8, flex: "none" }}>
          <button className="btn" style={{ flex: "none", padding: "8px 16px" }} onClick={() => setImporting(true)}>
            Import a pool
          </button>
          <button
            className="btn primary"
            style={{ flex: "none", padding: "8px 16px" }}
            onClick={() => setCreating(true)}
          >
            Create pool
          </button>
        </div>
      </div>
      {importing && (
        <ImportPool
          onClose={() => setImporting(false)}
          onStarted={(jobId, name) => {
            setImporting(false);
            addJob(jobId, `Importing ${name}`);
          }}
        />
      )}

      {error && <ErrorBanner>{error}</ErrorBanner>}
      {actionError && <ErrorBanner>{actionError}</ErrorBanner>}
      {loading && !data && <Loading rows={3} />}

      <div className="grid" style={{ gap: 14 }}>
        {data?.map((pool) => {
          const pct = pool.size ? (pool.allocated / pool.size) * 100 : 0;
          return (
            <Card key={pool.name}>
              <div className="card-head">
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <h2 style={{ fontSize: 16 }}>{pool.name}</h2>
                  <Pill state={pool.status} />
                </div>
                <div style={{ display: "flex", gap: 7, alignItems: "center" }}>
                  <span className={`pill ${level(pct) || "mute"}`}>{pct.toFixed(0)}% used</span>
                  <button
                    className="btn"
                    style={{ flex: "none" }}
                    disabled={scrubbing !== null || pool.scan?.state === "SCANNING"}
                    onClick={() => void scrub(pool.name)}
                  >
                    {scrubbing === pool.name ? "Starting…" : "Scrub"}
                  </button>
                  <button
                    className="btn danger"
                    style={{ flex: "none" }}
                    onClick={() => {
                      setCascade(false);
                      setExporting(pool);
                    }}
                  >
                    Export
                  </button>
                </div>
              </div>

              <Bar pct={pct} />
              <div
                className="grid"
                style={{ gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: 12, margin: "14px 0 4px" }}
              >
                <Glance label="Capacity" value={bytes(pool.size)} sub="total" />
                <Glance label="Used" value={bytes(pool.allocated)} sub={`${pct.toFixed(1)}%`} />
                <Glance label="Free" value={bytes(pool.free)} sub="available" />
                <Glance
                  label="Last scrub"
                  value={pool.scan?.endedAt ? when(pool.scan.endedAt) : "never"}
                  sub={
                    pool.scan?.state === "SCANNING"
                      ? `running ${(pool.scan.percentage ?? 0).toFixed(0)}%`
                      : (pool.scan?.state ?? "").toLowerCase() || "—"
                  }
                />
              </div>

              {forecastLine(forecasts?.find((f) => f.pool === pool.name)) && (
                <div style={{ color: "var(--muted)", fontSize: 12.5, marginTop: 6 }}>
                  {forecastLine(forecasts?.find((f) => f.pool === pool.name))}
                </div>
              )}

              <div style={{ marginTop: 12, borderTop: "1px solid var(--line)", paddingTop: 12 }}>
                <span className="card-title">Layout</span>
                <div className="grid" style={{ gap: 8, marginTop: 10 }}>
                  {pool.vdevs.map((v, i) => (
                    <div key={i} style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                      <span className="pill info">{v.type.toLowerCase()}</span>
                      {v.disks.map((d) => (
                        <span
                          key={d.disk}
                          className="mono"
                          style={{ fontSize: 12.5, color: d.status === "ONLINE" ? "var(--muted)" : "var(--bad)" }}
                        >
                          {d.disk}
                        </span>
                      ))}
                    </div>
                  ))}
                  {!pool.vdevs.length && <Empty>Layout unavailable.</Empty>}
                  {!!pool.cache.length && <Extra label="cache" disks={pool.cache} />}
                  {!!pool.log.length && <Extra label="log" disks={pool.log} />}
                  {!!pool.spare.length && <Extra label="spare" disks={pool.spare} />}
                </div>
              </div>
            </Card>
          );
        })}
      </div>

      {creating && (
        <CreatePool
          onClose={() => setCreating(false)}
          onStarted={(id, label) => {
            addJob(id, label);
            setCreating(false);
            void reload();
          }}
        />
      )}

      {exporting && (
        <DangerConfirm
          what="pool"
          name={exporting.name}
          verb="Export"
          onCancel={() => setExporting(null)}
          onConfirm={async (confirm) => {
            const { jobId } = await del<{ jobId: number }>(`/api/pools/${encodeURIComponent(exporting.name)}`, {
              confirm,
              destroy: false,
              cascade,
            });
            addJob(jobId, `Exporting ${exporting.name}`);
            await reload();
          }}
          extra={
            <>
              <p className="modal-text" style={{ marginTop: 10 }}>
                Exporting detaches the pool but leaves the data on the disks, so it can be imported again. It does not
                erase anything. Shares and apps that depend on it will stop.
              </p>
              <Toggle
                checked={cascade}
                onChange={setCascade}
                label="Also remove the shares and scheduled tasks that point at this pool"
              />
              <p className="modal-text" style={{ marginTop: 6, fontSize: 12.5 }}>
                {cascade
                  ? "They are deleted, and importing the pool again does not bring them back — they would have to be set up again."
                  : "Left off, they stay configured and start working again when the pool is imported."}
              </p>
            </>
          }
        />
      )}

      {tray}
    </>
  );
}

interface UnusedDisk {
  name: string;
  model: string | null;
  size: number;
  serial: string | null;
  type?: string;
  /** What is on the drive already, in words, or null for a blank one. */
  previous: string | null;
}

function CreatePool({
  onClose,
  onStarted,
}: {
  onClose: () => void;
  onStarted: (jobId: number, label: string) => void;
}) {
  const {
    data: layouts,
    error: listError,
    loading,
    reload,
  } = useResource<{ drives: UnusedDisk[] }>("/api/pools/layouts", 0);
  const [name, setName] = useState("");
  const [typed, setTyped] = useState("");
  const [layout, setLayout] = useState("MIRROR");
  const [picked, setPicked] = useState<string[]>([]);
  const [erase, setErase] = useState<string[]>([]);
  const [spareName, setSpareName] = useState("");
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);

  const free = layouts?.drives ?? [];
  // Only drives still on the list count: one that vanished in a rescan must
  // not stay selected behind the form's back.
  const chosen = picked.filter((n) => free.some((d) => d.name === n));
  const dirty = free.filter((d) => chosen.includes(d.name) && d.previous);
  const agreed = dirty.every((d) => erase.includes(d.name));
  // A spare waits beside the pool and takes over when a member fails. Only a
  // blank drive is offered, so there is no second "may be erased" to tick, and
  // none for a stripe, which has nothing a spare could stand in for.
  const spareChoices = layout === "STRIPE" ? [] : free.filter((d) => !chosen.includes(d.name) && !d.previous);
  const spare = spareChoices.some((d) => d.name === spareName) ? spareName : "";
  const erased = chosen.length + (spare ? 1 : 0);

  const { busy, error, submit } = useSubmit(async () => {
    const { jobId } = await post<{ jobId: number }>("/api/pools", {
      name,
      layout,
      disks: chosen,
      spares: spare ? [spare] : [],
      overwrite: erase.filter((n) => chosen.includes(n)),
      confirm: typed,
    });
    onStarted(jobId, `Creating ${name}`);
  });

  // Minimum members, so the form cannot ask the NAS for something it will refuse.
  const need: Record<string, number> = { STRIPE: 1, MIRROR: 2, RAIDZ1: 3, RAIDZ2: 4, RAIDZ3: 5 };
  const enough = chosen.length >= (need[layout] ?? 1);

  async function rescan() {
    setScanning(true);
    setScanError(null);
    try {
      await post("/api/disks/rescan");
      await reload();
    } catch (e) {
      setScanError(`The scan did not finish: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setScanning(false);
    }
  }

  return (
    <Modal
      title="Create a pool"
      subtitle="Only disks not already in a pool are listed. Building a pool erases every disk in it."
      onClose={() => !busy && onClose()}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn" onClick={() => void rescan()} disabled={scanning || busy}>
            {scanning ? "Scanning…" : "Scan for disks"}
          </button>
          <button
            className="btn danger-solid"
            disabled={busy || !name || !enough || !agreed || typed !== name}
            onClick={() => void submit(undefined as void)}
          >
            {busy ? "Starting…" : `Erase ${erased} disk${erased === 1 ? "" : "s"} and create`}
          </button>
        </>
      }
    >
      <Field label="Pool name">
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="tank2" autoFocus />
      </Field>

      <Field
        label="Layout"
        hint={`${layout} needs at least ${need[layout] ?? 1} disk${(need[layout] ?? 1) > 1 ? "s" : ""}.`}
      >
        <Select value={layout} onChange={(e) => setLayout(e.target.value)}>
          <option value="STRIPE">Stripe — no redundancy, any disk lost loses the pool</option>
          <option value="MIRROR">Mirror — every disk holds a full copy</option>
          <option value="RAIDZ1">RAIDZ1 — survives one disk failure</option>
          <option value="RAIDZ2">RAIDZ2 — survives two</option>
          <option value="RAIDZ3">RAIDZ3 — survives three</option>
        </Select>
      </Field>

      <Field label={`Disks (${chosen.length} selected)`}>
        <div className="grid" style={{ gap: 7 }}>
          {free.map((d) => {
            const on = chosen.includes(d.name);
            return (
              <div key={d.name}>
                <label className={`disk-pick ${on ? "on" : ""}`}>
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={() => setPicked((p) => (on ? p.filter((x) => x !== d.name) : [...p, d.name]))}
                  />
                  <span className="mono" style={{ minWidth: 46 }}>
                    {d.name}
                  </span>
                  <span style={{ flex: 1, color: "var(--muted)", fontSize: 12.5 }}>
                    {d.model ?? "Unknown model"}
                    {d.serial ? ` · ${d.serial}` : ""}
                  </span>
                  <span className="num" style={{ fontSize: 12.5 }}>
                    {bytes(d.size)}
                  </span>
                </label>
                {d.previous && (
                  <label
                    className="toggle"
                    style={{ margin: "4px 0 2px 26px", color: "var(--bad)", fontSize: 12.5, opacity: on ? 1 : 0.75 }}
                  >
                    {on && (
                      <input
                        type="checkbox"
                        checked={erase.includes(d.name)}
                        onChange={(e) =>
                          setErase((all) => (e.target.checked ? [...all, d.name] : all.filter((x) => x !== d.name)))
                        }
                      />
                    )}
                    <span>
                      Not empty. {d.previous}
                      {on ? " Tick to confirm it may be erased." : ""}
                    </span>
                  </label>
                )}
              </div>
            );
          })}
          {loading && !layouts && <Loading rows={2} />}
          {layouts && !free.length && (
            <Empty>Every disk is already in a pool. Use “Scan for disks” after adding one.</Empty>
          )}
        </div>
      </Field>

      {spareChoices.length > 0 && (
        <Field
          label="Hot spare (optional)"
          hint="An extra disk that sits idle and takes over by itself when one of the pool's disks fails."
        >
          <Select value={spare} onChange={(e) => setSpareName(e.target.value)}>
            <option value="">No spare</option>
            {spareChoices.map((d) => (
              <option key={d.name} value={d.name}>
                {d.name} — {d.model ?? "Unknown model"} · {bytes(d.size)}
              </option>
            ))}
          </Select>
        </Field>
      )}

      {!!name && enough && (
        <Field label={`Type ${name} again to confirm`} hint="Everything on the selected disks is erased.">
          <Input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={name} autoComplete="off" />
        </Field>
      )}

      {listError && <ErrorBanner>{listError}</ErrorBanner>}
      {scanError && <ErrorBanner>{scanError}</ErrorBanner>}
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </Modal>
  );
}

const Extra = ({ label, disks }: { label: string; disks: string[] }) => (
  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
    <span className="pill mute">{label}</span>
    <span className="mono" style={{ fontSize: 12.5, color: "var(--muted)" }}>
      {disks.join(", ")}
    </span>
  </div>
);

/* ---------------------------------------------------------------- datasets */

interface Dataset {
  id: string;
  name: string;
  pool: string;
  type: string;
  encrypted: boolean;
  locked?: boolean;
  used: number | null;
  available: number | null;
  referenced: number | null;
  quota: number | null;
  compression: string | null;
  mountpoint: string;
}

/** Order two dataset names as a tree walk would: parent, then its children, then its next sibling. */
interface ImportablePool {
  name: string;
  guid: string;
  status: string;
  hostname: string | null;
}

/**
 * Bring back a pool the NAS can see on its drives but is not using: one that
 * was disconnected here, or drives moved over from another machine.
 */
function ImportPool({ onClose, onStarted }: { onClose: () => void; onStarted: (jobId: number, name: string) => void }) {
  const [found, setFound] = useState<ImportablePool[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    get<ImportablePool[]>("/api/pools/importable")
      .then((rows) => live && setFound(rows))
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, []);
  async function bring(p: ImportablePool) {
    setBusy(p.guid);
    setError(null);
    try {
      const { jobId } = await post<{ jobId: number }>("/api/pools/import", { guid: p.guid });
      onStarted(jobId, p.name);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(null);
    }
  }
  return (
    <Modal title="Import a pool" onClose={onClose}>
      <p style={{ marginTop: 0 }}>
        Pools that are on this server&apos;s drives but not in use. Importing one brings its folders and files back as
        they were; nothing on the drives is erased.
      </p>
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {!found && !error && <Loading />}
      {found && found.length === 0 && (
        <Empty>
          No pool is waiting to be imported. If you just plugged drives in, give them a minute and look again.
        </Empty>
      )}
      {found?.map((p) => (
        <div key={p.guid} style={{ display: "flex", alignItems: "center", gap: 12, padding: "8px 0" }}>
          <div style={{ flex: 1 }}>
            <strong>{p.name}</strong> <Pill state={p.status}>{p.status.toLowerCase()}</Pill>
            {p.hostname && <div className="page-sub">last used on {p.hostname}</div>}
          </div>
          <button className="btn primary" disabled={busy !== null} onClick={() => void bring(p)}>
            {busy === p.guid ? "Importing…" : "Import"}
          </button>
        </div>
      ))}
    </Modal>
  );
}

export function byPath(a: string, b: string): number {
  const x = a.split("/");
  const y = b.split("/");
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return x.length - y.length;
}

export function DatasetsPage() {
  const { data, error, loading, reload } = useResource<Dataset[]>("/api/datasets", 60_000);
  const [filter, setFilter] = useState("");
  const [creating, setCreating] = useState(false);
  const [removing, setRemoving] = useState<Dataset | null>(null);

  const rows = useMemo(() => {
    const all = data ?? [];
    const needle = filter.trim().toLowerCase();
    const matching = needle ? all.filter((d) => d.name.toLowerCase().includes(needle)) : all;
    // Sorted a path segment at a time, so children sit under their own
    // parent. Comparing whole names put "tank/media-old" and "tank/media.bak"
    // between "tank/media" and "tank/media/tv" — and the indentation then
    // showed tv as a child of media.bak.
    return [...matching].sort((a, b) => byPath(a.name, b.name));
  }, [data, filter]);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Datasets</h1>
          <div className="page-sub">{data ? `${data.length} datasets and volumes` : " "}</div>
        </div>
        <div style={{ display: "flex", gap: 10 }}>
          <Input
            style={{ maxWidth: 220 }}
            placeholder="Filter…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <button
            className="btn primary"
            style={{ flex: "none", padding: "8px 16px" }}
            onClick={() => setCreating(true)}
          >
            New dataset
          </button>
        </div>
      </div>

      {error && <ErrorBanner>{error}</ErrorBanner>}

      <Card>
        {loading && !data ? (
          <Loading rows={5} />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Type</th>
                  <th className="num">Used</th>
                  <th className="num">Available</th>
                  <th className="num">Referenced</th>
                  <th className="num">Quota</th>
                  <th className="num">Compress</th>
                  <th style={{ width: 80 }} />
                </tr>
              </thead>
              <tbody>
                {rows.map((d) => {
                  const depth = d.name.split("/").length - 1;
                  const leaf = d.name.split("/").pop();
                  return (
                    <tr key={d.id}>
                      <td>
                        <span className="tree-name">
                          <span className="tree-indent" style={{ width: depth * 14 }} />
                          <span
                            style={{ color: depth ? "var(--text)" : "var(--accent)", fontWeight: depth ? 400 : 600 }}
                          >
                            {leaf}
                          </span>
                          {d.encrypted && <span className="pill mute">encrypted</span>}
                        </span>
                      </td>
                      <td style={{ color: "var(--muted)" }}>{d.type === "VOLUME" ? "zvol" : "dataset"}</td>
                      <td className="num">{bytes(d.used)}</td>
                      <td className="num" style={{ color: "var(--muted)" }}>
                        {bytes(d.available)}
                      </td>
                      <td className="num" style={{ color: "var(--muted)" }}>
                        {bytes(d.referenced)}
                      </td>
                      <td className="num" style={{ color: "var(--muted)" }}>
                        {d.quota ? bytes(d.quota) : "—"}
                      </td>
                      <td className="num" style={{ color: "var(--muted)" }}>
                        {d.compression ?? "—"}
                      </td>
                      <td>
                        {depth > 0 && (
                          <button
                            className="btn danger"
                            style={{ flex: "none", padding: "4px 10px" }}
                            onClick={() => setRemoving(d)}
                          >
                            Delete
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {!rows.length && (
                  <tr>
                    <td colSpan={8}>
                      <Empty>{filter ? "Nothing matches that filter." : "No datasets."}</Empty>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {creating && (
        <CreateDataset
          pools={[...new Set((data ?? []).map((d) => d.pool))]}
          onClose={() => setCreating(false)}
          onSaved={() => {
            setCreating(false);
            void reload();
          }}
        />
      )}

      {removing && (
        <DangerConfirm
          what="dataset"
          name={removing.id}
          verb="Delete"
          onCancel={() => setRemoving(null)}
          onConfirm={async (confirm) => {
            await del(`/api/datasets?id=${encodeURIComponent(removing.id)}`, { confirm, recursive: true });
            await reload();
          }}
          extra={
            <p className="modal-text" style={{ marginTop: 10 }}>
              Everything inside it, including its snapshots and any child datasets, goes with it.
            </p>
          }
        />
      )}
    </>
  );
}

function CreateDataset({ pools, onClose, onSaved }: { pools: string[]; onClose: () => void; onSaved: () => void }) {
  const [pool, setPool] = useState(pools[0] ?? "");
  const [name, setName] = useState("");
  const [compression, setCompression] = useState("LZ4");
  const [quotaGb, setQuotaGb] = useState("");
  const [comments, setComments] = useState("");
  const [encrypt, setEncrypt] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [encryptWith, setEncryptWith] = useState<"passphrase" | "key">("passphrase");

  const { busy, error, submit } = useSubmit(async () => {
    await post("/api/datasets", {
      name: `${pool}/${name}`,
      type: "FILESYSTEM",
      compression,
      quota: quotaGb ? Number(quotaGb) * 1024 ** 3 : undefined,
      comments: comments || undefined,
      encrypt,
      encryptWith: encrypt ? encryptWith : undefined,
      passphrase: encrypt && encryptWith === "passphrase" ? passphrase : undefined,
    });
    onSaved();
  });

  return (
    <Modal
      title="New dataset"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || !pool || !name}
            onClick={() => void submit(undefined as void)}
          >
            {busy ? "Creating…" : "Create"}
          </button>
        </>
      }
    >
      <div className="row">
        <Field label="Pool">
          <Select value={pool} onChange={(e) => setPool(e.target.value)}>
            {pools.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Name" hint="Use a/b to nest.">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="media" autoFocus />
        </Field>
      </div>

      <Field
        label="Compression"
        hint="LZ4 is the sensible default: it costs almost nothing and usually wins space back."
      >
        <Select value={compression} onChange={(e) => setCompression(e.target.value)}>
          <option value="LZ4">LZ4</option>
          <option value="ZSTD">ZSTD — smaller, more CPU</option>
          <option value="GZIP">GZIP</option>
          <option value="OFF">Off</option>
        </Select>
      </Field>

      <div style={{ display: "grid", gap: 8, margin: "6px 0 10px" }}>
        <Toggle checked={encrypt} onChange={setEncrypt} label="Encrypt it" />
        {encrypt && (
          <Field
            label="Opened with"
            hint={
              encryptWith === "key"
                ? "The NAS makes a key and keeps it, so the folder opens by itself at every start. Export the key under Backups & checks and keep it somewhere else: without it the data cannot be read on another machine."
                : "The folder can be locked, and stays locked after a restart until the passphrase is typed."
            }
          >
            <Select value={encryptWith} onChange={(e) => setEncryptWith(e.target.value as "passphrase" | "key")}>
              <option value="passphrase">A passphrase you choose</option>
              <option value="key">A key kept by the NAS</option>
            </Select>
          </Field>
        )}
        {encrypt && encryptWith === "passphrase" && (
          <Field
            label="Passphrase"
            hint="At least 8 characters. Without it the folder's contents cannot be read by anyone, including you."
          >
            <Input
              type="password"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              autoComplete="off"
            />
          </Field>
        )}
      </div>
      <Field label="Quota in GB (optional)" hint="Blank means it can use whatever the pool has.">
        <Input
          type="number"
          min="0"
          value={quotaGb}
          onChange={(e) => setQuotaGb(e.target.value)}
          placeholder="unlimited"
        />
      </Field>

      <Field label="Comment (optional)">
        <Input value={comments} onChange={(e) => setComments(e.target.value)} placeholder="What lives here" />
      </Field>

      {error && <ErrorBanner>{error}</ErrorBanner>}
    </Modal>
  );
}

/* -------------------------------------------------------------------- apps */
