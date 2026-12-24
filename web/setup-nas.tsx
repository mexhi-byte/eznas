import { useEffect, useRef, useState } from "react";
import { bytes, get, post } from "./api";
import { ErrorBanner, Loading } from "./components";
import { Field, Input, Modal, Select, Toggle } from "./ui";

/**
 * A box with empty drives to a working home server, in one sitting.
 *
 * The pieces all exist as dialogs — pool, folder, user, share, snapshot
 * schedule, scrub — and a first-time owner would have to find each, in the
 * right order, knowing what the next one needs from the last. This asks the
 * questions in that order with the usual answers filled in, shows one
 * summary, and then does the work in sequence, saying what it is doing and
 * stopping at the first thing that fails rather than pretending.
 */

type Step = "pool" | "folders" | "people" | "protection" | "summary" | "run";
const STEPS: Array<{ id: Step; label: string }> = [
  { id: "pool", label: "Pool" },
  { id: "folders", label: "Folders" },
  { id: "people", label: "People" },
  { id: "protection", label: "Protection" },
  { id: "summary", label: "Go" },
];

interface Layouts {
  drives: Array<{
    name: string;
    size: number;
    type?: string;
    model: string | null;
    serial: string | null;
    /** What is on the drive already, in words, or null for a blank one. */
    previous: string | null;
  }>;
  options: Array<{
    layout: string;
    usable: number;
    survives: number;
    summary: string;
    note: string;
    recommended: boolean;
  }>;
}
interface Person {
  username: string;
  password: string;
}
interface StepResult {
  label: string;
  state: "pending" | "running" | "done" | "failed" | "skipped";
  detail?: string;
}

const SUGGESTED = ["Family", "Media", "Backups"];

/** The NAS said the job failed — as opposed to the question not getting through. */
class JobFailed extends Error {}

export function SetupNasWizard({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [step, setStep] = useState<Step>("pool");
  const [layouts, setLayouts] = useState<Layouts | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [poolName, setPoolName] = useState("tank");
  const [layout, setLayout] = useState("");
  const [folders, setFolders] = useState<string[]>([...SUGGESTED]);
  const [customFolder, setCustomFolder] = useState("");
  const [people, setPeople] = useState<Person[]>([{ username: "", password: "" }]);
  const [snapshots, setSnapshots] = useState(true);
  const [scrub, setScrub] = useState(true);
  const [smart, setSmart] = useState(true);
  const [results, setResults] = useState<StepResult[]>([]);
  // Pools that are already here. A run that stopped after building the pool
  // leaves no unused drives, so "run this again" has to be able to carry on
  // with the pool it made rather than dead-end on the first page.
  const [pools, setPools] = useState<string[]>([]);
  const [existing, setExisting] = useState("");
  const [erase, setErase] = useState<string[]>([]);
  const [typed, setTyped] = useState("");
  const [running, setRunning] = useState(false);
  const [askStop, setAskStop] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [stopping, setStopping] = useState(false);
  // Read between steps. A ref, because the loop that reads it started before
  // whatever render the button was pressed in.
  const cancel = useRef(false);

  useEffect(() => {
    let gone = false;
    Promise.all([get<Layouts>("/api/pools/layouts"), get<Array<{ name: string }>>("/api/pools").catch(() => [])])
      .then(([l, ps]) => {
        if (gone) return;
        setLayouts(l);
        setLayout(l.options.find((o) => o.recommended)?.layout ?? "");
        setPools(ps.map((p) => p.name));
        if (!l.drives.length && ps.length) setExisting(ps[0].name);
      })
      .catch((e) => !gone && setLoadError(e instanceof Error ? e.message : String(e)));
    return () => {
      gone = true;
      // If the dialog is torn down some other way, the work still stops at the
      // end of the step in hand instead of carrying on unseen.
      cancel.current = true;
    };
  }, []);

  const chosen = layouts?.options.find((o) => o.layout === layout);
  const pool = existing || poolName;
  const dirty = (layouts?.drives ?? []).filter((d) => d.previous);
  const agreed = dirty.every((d) => erase.includes(d.name));
  const poolReady = existing ? true : !!chosen && !!poolName.trim() && agreed;

  /** Closing while work is in hand asks first, and stops rather than hides. */
  function requestClose() {
    if (running) setAskStop(true);
    else onClose();
  }
  const validPeople = people.filter((p) => p.username.trim() && p.password.length >= 8);
  const index = STEPS.findIndex((s) => s.id === step);

  async function run() {
    setStep("run");
    setRunning(true);
    setStopped(false);
    setStopping(false);
    cancel.current = false;

    /** "Already there" is a step done, which is what makes running this twice safe. */
    const skip = (why: string) => `already there — ${why}`;
    // What exists before anything is touched, so a second run picks up where
    // the first stopped instead of failing on the first thing it made.
    const before = {
      datasets: new Set<string>(),
      users: new Map<string, number>(),
      shares: new Set<string>(),
      snapshotted: new Set<string>(),
      scrubbed: new Set<string>(),
      selfTests: 0,
    };
    const lookUp = async () => {
      const [ds, us, sh, tasks, safety] = await Promise.all([
        get<Array<{ name: string }>>("/api/datasets").catch(() => []),
        get<Array<{ id: number; username: string }>>("/api/users").catch(() => []),
        get<{ smb?: Array<{ name: string }> }>("/api/shares").catch(() => ({ smb: [] })),
        get<Array<{ dataset: string }>>("/api/snapshot-tasks").catch(() => []),
        get<{ scrubs?: Array<{ pool: string }>; smartTests?: unknown[] }>("/api/safety").catch(() => ({})),
      ]);
      for (const d of ds) before.datasets.add(d.name);
      for (const u of us) before.users.set(u.username, u.id);
      for (const x of sh.smb ?? []) before.shares.add(String(x.name).toLowerCase());
      for (const t of tasks) before.snapshotted.add(t.dataset);
      for (const x of (safety as { scrubs?: Array<{ pool: string }> }).scrubs ?? []) before.scrubbed.add(x.pool);
      before.selfTests = ((safety as { smartTests?: unknown[] }).smartTests ?? []).length;
    };

    const plan: Array<{ label: string; go: (ctx: Record<string, unknown>) => Promise<string | void> }> = [];
    if (!existing) {
      plan.push({
        label: `Create the pool ${poolName} (${layout})`,
        go: async () => {
          const { jobId } = await post<{ jobId: number }>("/api/pools", {
            name: poolName,
            layout,
            disks: layouts!.drives.map((d) => d.name),
            overwrite: erase,
            confirm: typed,
          });
          // Building a pool takes a little while; wait for the NAS to say so.
          // One poll that does not come back is not the pool failing: the
          // build is still going on the NAS, so ask again before giving up.
          let misses = 0;
          for (;;) {
            try {
              const j = await get<{ state: string; error: string | null }>(`/api/jobs/${jobId}`);
              misses = 0;
              if (j.state === "SUCCESS") return;
              if (j.state === "FAILED" || j.state === "ABORTED")
                throw new JobFailed(j.error ?? "The NAS could not build the pool.");
            } catch (e) {
              if (e instanceof JobFailed) throw e;
              if (++misses >= 40) {
                throw new Error(
                  `Lost touch with the console while the pool was being built (${e instanceof Error ? e.message : String(e)}). The NAS may still be building it — check the Pools tab, then run this again to carry on with that pool.`,
                  { cause: e },
                );
              }
            }
            await new Promise((r) => setTimeout(r, 1500));
          }
        },
      });
    }
    for (const f of folders) {
      plan.push({
        label: `Create the folder ${f}`,
        go: async () => {
          if (before.datasets.has(`${pool}/${f}`)) return skip("left as it is");
          await post("/api/datasets", { name: `${pool}/${f}`, type: "FILESYSTEM", compression: "LZ4" });
        },
      });
    }
    for (const p of validPeople) {
      plan.push({
        label: `Create the account ${p.username}`,
        go: async (ctx) => {
          const name = p.username.trim();
          const had = before.users.get(name);
          if (had !== undefined) {
            (ctx.userIds as number[]).push(had);
            return skip("its password was not changed");
          }
          const u = await post<{ id: number }>("/api/users", {
            username: name,
            fullName: name,
            password: p.password,
            smb: true,
          });
          (ctx.userIds as number[]).push(u.id);
        },
      });
    }
    for (const f of folders) {
      plan.push({
        label: `Share ${f} with everyone in the household`,
        go: async (ctx) => {
          if (before.shares.has(f.toLowerCase())) return skip("who can open it was not changed");
          const r = await post<{ startedService: boolean }>("/api/shares/smb", {
            name: f,
            path: `/mnt/${pool}/${f}`,
            readOnly: false,
            access: (ctx.userIds as number[]).map((id) => ({ kind: "user", id, level: "write" })),
            recursive: true,
          });
          return r.startedService ? "and switched Windows file sharing on" : undefined;
        },
      });
    }
    if (snapshots) {
      for (const f of folders) {
        plan.push({
          label: `Take a snapshot of ${f} every night, kept two weeks`,
          go: async () => {
            if (before.snapshotted.has(`${pool}/${f}`)) return skip("it has a schedule");
            await post("/api/snapshot-tasks", {
              dataset: `${pool}/${f}`,
              recursive: true,
              lifetimeValue: 2,
              lifetimeUnit: "WEEK",
              schedule: { minute: "0", hour: "2" },
            });
          },
        });
      }
    }
    if (scrub)
      plan.push({
        label: `Scrub ${pool} monthly`,
        go: async () => {
          if (before.scrubbed.has(pool)) return skip("it has a schedule");
          await post("/api/safety/scrubs", { pool });
        },
      });
    if (smart)
      plan.push({
        label: "Test every drive weekly",
        go: async () => {
          if (before.selfTests > 0) return skip("a self-test schedule exists");
          await post("/api/safety/smart-tests", { type: "SHORT" });
        },
      });

    const state: StepResult[] = plan.map((p) => ({ label: p.label, state: "pending" }));
    setResults([...state]);
    const ctx: Record<string, unknown> = { userIds: [] };
    try {
      await lookUp();
      for (let i = 0; i < plan.length; i++) {
        // Asked to stop: what is done stays done, and nothing else is started.
        if (cancel.current) {
          for (let j = i; j < plan.length; j++) state[j] = { ...state[j], state: "skipped", detail: "not started" };
          setResults([...state]);
          setStopped(true);
          return;
        }
        state[i] = { ...state[i], state: "running" };
        setResults([...state]);
        try {
          const detail = await plan[i].go(ctx);
          state[i] = { ...state[i], state: "done", detail: detail ?? undefined };
        } catch (e) {
          state[i] = { ...state[i], state: "failed", detail: e instanceof Error ? e.message : String(e) };
          setResults([...state]);
          return;
        }
        setResults([...state]);
      }
    } finally {
      setRunning(false);
      setAskStop(false);
      setStopping(false);
    }
  }

  const finished = results.length > 0 && results.every((r) => r.state === "done");
  const failed = results.find((r) => r.state === "failed");

  return (
    <Modal
      title="Set up this NAS"
      subtitle="A pool, some folders, the people, the shares, and the protection — then one button."
      onClose={requestClose}
      wide
      footer={
        step === "run" ? (
          running ? (
            // Never a button that closes the dialog under a run in progress.
            // This one asks the run to stop, and says so.
            <button className="btn" disabled={stopping} onClick={() => setAskStop(true)}>
              {stopping ? "Stopping after this step…" : "Stop"}
            </button>
          ) : (
            <button className="btn primary" onClick={finished ? onDone : onClose}>
              {finished ? "Open the console" : "Close"}
            </button>
          )
        ) : (
          <>
            {index > 0 && (
              <button className="btn" style={{ marginRight: "auto" }} onClick={() => setStep(STEPS[index - 1].id)}>
                Back
              </button>
            )}
            <button className="btn" onClick={onClose}>
              Cancel
            </button>
            {step === "summary" ? (
              <button
                className={existing ? "btn primary" : "btn danger-solid"}
                onClick={() => void run()}
                disabled={!poolReady || !folders.length || (!existing && typed !== poolName)}
              >
                {existing ? "Do it" : `Erase ${layouts?.drives.length ?? 0} drives and do it`}
              </button>
            ) : (
              <button
                className="btn primary"
                disabled={(step === "pool" && !poolReady) || (step === "folders" && !folders.length)}
                onClick={() => setStep(STEPS[index + 1].id)}
              >
                Next
              </button>
            )}
          </>
        )
      }
    >
      {step !== "run" && (
        <ol className="wizard-steps">
          {STEPS.map((s, i) => (
            <li key={s.id} className={s.id === step ? "on" : i < index ? "done" : ""}>
              <span>{i + 1}</span>
              {s.label}
            </li>
          ))}
        </ol>
      )}

      {step === "pool" && (
        <>
          {loadError && <ErrorBanner>{loadError}</ErrorBanner>}
          {!layouts && !loadError && <Loading rows={3} />}
          {layouts && !layouts.drives.length && !pools.length && (
            <p className="modal-text">
              There is no drive that is not already in use, and no pool to carry on with. Add a drive, or check the
              Drives page for one that needs wiping first.
            </p>
          )}
          {layouts && pools.length > 0 && (
            <>
              <p className="modal-text" style={{ marginTop: 0 }}>
                {layouts.drives.length
                  ? "There is already a pool here. Build a new one from the unused drives, or set up the one that exists."
                  : "Every drive is already in a pool, so this carries on with a pool that exists: folders, people, shares and protection. Anything already there is left as it is."}
              </p>
              <Field label="Pool to set up">
                <Select value={existing} onChange={(e) => setExisting(e.target.value)}>
                  {layouts.drives.length > 0 && <option value="">A new pool from the unused drives</option>}
                  {pools.map((p) => (
                    <option key={p} value={p}>
                      {p} (already here)
                    </option>
                  ))}
                </Select>
              </Field>
            </>
          )}
          {layouts && layouts.drives.length > 0 && !existing && (
            <>
              <p className="modal-text" style={{ marginTop: 0 }}>
                {layouts.drives.length} drive{layouts.drives.length === 1 ? "" : "s"} not in any pool. All of them go
                into the pool, and everything on them is erased:
              </p>
              <div className="grid" style={{ gap: 6, marginBottom: 12 }}>
                {layouts.drives.map((d) => (
                  <div key={d.name}>
                    <div className="disk-pick on" style={{ cursor: "default" }}>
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
                    </div>
                    {d.previous && (
                      <label
                        className="toggle"
                        style={{ margin: "4px 0 2px 8px", color: "var(--bad)", fontSize: 12.5 }}
                      >
                        <input
                          type="checkbox"
                          checked={erase.includes(d.name)}
                          onChange={(e) =>
                            setErase((all) => (e.target.checked ? [...all, d.name] : all.filter((x) => x !== d.name)))
                          }
                        />
                        <span>Not empty. {d.previous} Tick to confirm it may be erased.</span>
                      </label>
                    )}
                  </div>
                ))}
              </div>
              <Field label="Pool name" hint="Short, lower-case. It becomes part of every folder's path.">
                <Input
                  value={poolName}
                  onChange={(e) => setPoolName(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ""))}
                />
              </Field>
              <div className="layout-options">
                {layouts.options.map((o) => (
                  <label key={o.layout} className={`layout-option ${layout === o.layout ? "on" : ""}`}>
                    <input
                      type="radio"
                      name="layout"
                      checked={layout === o.layout}
                      onChange={() => setLayout(o.layout)}
                    />
                    <div>
                      <div>
                        <strong>{o.layout.toLowerCase()}</strong>
                        {o.recommended && (
                          <span className="pill ok" style={{ marginLeft: 8 }}>
                            recommended
                          </span>
                        )}
                      </div>
                      <div className="modal-text" style={{ margin: "2px 0" }}>
                        {o.summary}
                      </div>
                      <div className="stat-foot">{o.note}</div>
                    </div>
                  </label>
                ))}
              </div>
            </>
          )}
        </>
      )}

      {step === "folders" && (
        <>
          <p className="modal-text" style={{ marginTop: 0 }}>
            Each becomes its own folder on the pool, with its own snapshots and its own share. Three is a good start.
          </p>
          <div style={{ display: "grid", gap: 6 }}>
            {[...new Set([...SUGGESTED, ...folders])].map((f) => (
              <Toggle
                key={f}
                checked={folders.includes(f)}
                onChange={(on) => setFolders((cur) => (on ? [...cur, f] : cur.filter((x) => x !== f)))}
                label={f}
              />
            ))}
          </div>
          <Field label="Another folder" hint="Letters, numbers, dashes.">
            <div style={{ display: "flex", gap: 8 }}>
              <Input
                value={customFolder}
                onChange={(e) => setCustomFolder(e.target.value.replace(/[^A-Za-z0-9_-]/g, ""))}
                placeholder="Photos"
              />
              <button
                className="btn"
                style={{ flex: "none" }}
                disabled={!customFolder || folders.includes(customFolder)}
                onClick={() => {
                  setFolders((cur) => [...cur, customFolder]);
                  setCustomFolder("");
                }}
              >
                Add
              </button>
            </div>
          </Field>
        </>
      )}

      {step === "people" && (
        <>
          <p className="modal-text" style={{ marginTop: 0 }}>
            One account per person. Each signs in to the shared folders with these from a Windows or Mac machine.
            Passwords need at least 8 characters. Leave this empty to add people later.
          </p>
          {people.map((p, i) => (
            <div key={i} style={{ display: "flex", gap: 8, marginBottom: 8 }}>
              <Input
                value={p.username}
                placeholder="anna"
                onChange={(e) =>
                  setPeople((cur) =>
                    cur.map((x, j) =>
                      j === i ? { ...x, username: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, "") } : x,
                    ),
                  )
                }
              />
              <Input
                type="password"
                value={p.password}
                placeholder="password"
                autoComplete="new-password"
                onChange={(e) =>
                  setPeople((cur) => cur.map((x, j) => (j === i ? { ...x, password: e.target.value } : x)))
                }
              />
              <button
                className="btn"
                style={{ flex: "none" }}
                onClick={() => setPeople((cur) => cur.filter((_, j) => j !== i))}
                disabled={people.length === 1}
              >
                ✕
              </button>
            </div>
          ))}
          <button className="btn" onClick={() => setPeople((cur) => [...cur, { username: "", password: "" }])}>
            Another person
          </button>
        </>
      )}

      {step === "protection" && (
        <div style={{ display: "grid", gap: 10 }}>
          <Toggle
            checked={snapshots}
            onChange={setSnapshots}
            label="Snapshot every folder nightly and keep two weeks, so a deleted file can come back"
          />
          <Toggle
            checked={scrub}
            onChange={setScrub}
            label={`Scrub ${pool} once a month, so silent corruption is found and repaired`}
          />
          <Toggle
            checked={smart}
            onChange={setSmart}
            label="Run a short self-test on every drive weekly, so a failing drive is caught early"
          />
          <p className="stat-foot">
            Copies off the NAS are the one thing this cannot set up for you: they need an account somewhere else.
            Backups &amp; checks has the form.
          </p>
        </div>
      )}

      {step === "summary" && (existing || chosen) && (
        <div className="kv">
          <div>
            <span>Pool</span>
            <b>
              {existing
                ? `${existing}, as it is`
                : `${poolName}, ${chosen!.layout.toLowerCase()} of ${layouts?.drives.length} drives, ${bytes(chosen!.usable)}`}
            </b>
          </div>
          <div>
            <span>Folders</span>
            <b>{folders.join(", ")}</b>
          </div>
          <div>
            <span>People</span>
            <b>{validPeople.length ? validPeople.map((p) => p.username).join(", ") : "none yet"}</b>
          </div>
          <div>
            <span>Shares</span>
            <b>
              {folders.length} folder{folders.length === 1 ? "" : "s"} to{" "}
              {validPeople.length ? "everyone above, read and write" : "nobody yet"}
            </b>
          </div>
          <div>
            <span>Protection</span>
            <b>
              {[snapshots && "nightly snapshots", scrub && "monthly scrub", smart && "weekly self-tests"]
                .filter(Boolean)
                .join(", ") || "none"}
            </b>
          </div>
        </div>
      )}

      {step === "summary" && !existing && chosen && (
        <Field
          label={`Type ${poolName} to confirm`}
          hint={`Building the pool erases all ${layouts?.drives.length ?? 0} drives listed on the first page.`}
        >
          <Input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={poolName} autoComplete="off" />
        </Field>
      )}

      {step === "run" && askStop && running && (
        <div className="notice warn" style={{ marginBottom: 12 }}>
          <div>
            <div>Stop here?</div>
            <div className="stat-foot">
              The step in hand is finished first — a pool half built cannot be abandoned — and nothing after it is
              started. What is already done stays.
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <button className="btn" style={{ flex: "none" }} onClick={() => setAskStop(false)} disabled={stopping}>
                Keep going
              </button>
              <button
                className="btn danger"
                style={{ flex: "none" }}
                disabled={stopping}
                onClick={() => {
                  cancel.current = true;
                  setStopping(true);
                }}
              >
                {stopping ? "Stopping after this step…" : "Stop after this step"}
              </button>
            </div>
          </div>
        </div>
      )}

      {step === "run" && (
        <div className="notice-list">
          {results.map((r, i) => (
            <div key={i} className={`notice ${r.state === "failed" ? "bad" : ""}`}>
              <span>
                {r.state === "done"
                  ? "✅"
                  : r.state === "failed"
                    ? "❌"
                    : r.state === "running"
                      ? "⏳"
                      : r.state === "skipped"
                        ? "–"
                        : "·"}
              </span>
              <div>
                <div>{r.label}</div>
                {r.detail && <div className="stat-foot">{r.detail}</div>}
              </div>
            </div>
          ))}
          {failed && (
            <p className="modal-text" style={{ color: "var(--warn)" }}>
              Stopped there. What was done before it is done and stays. Fix the reason and run this again: it carries on
              with the pool that exists and skips whatever is already in place.
            </p>
          )}
          {stopped && !failed && (
            <p className="modal-text" style={{ color: "var(--warn)" }}>
              Stopped as asked. What was done stays; run this again to do the rest.
            </p>
          )}
          {finished && <p className="modal-text">All done. The Home page now has something to show.</p>}
        </div>
      )}
    </Modal>
  );
}
