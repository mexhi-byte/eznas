import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    /** Whatever else the console said alongside the sentence. */
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/**
 * Which NAS the console is pointed at.
 *
 * Module-level rather than React context because every fetch needs it,
 * including ones fired from event handlers outside the tree.
 */
let connectionId: string | null = localStorage.getItem("tnui:connection");

export const getConnection = (): string | null => connectionId;
export function setConnection(id: string | null): void {
  connectionId = id;
  if (id) localStorage.setItem("tnui:connection", id);
  else localStorage.removeItem("tnui:connection");
}

/** Append the chosen server to any API path, preserving existing query. */
export function withConn(path: string): string {
  if (!connectionId || path.startsWith("/api/connections")) return path;
  return path + (path.includes("?") ? "&" : "?") + `c=${encodeURIComponent(connectionId)}`;
}

async function request<T>(rawPath: string, init?: RequestInit): Promise<T> {
  const path = withConn(rawPath);
  const res = await fetch(path, { credentials: "same-origin", ...init });
  /*
   * Signing in answers 401 for three different reasons — a wrong password, a
   * code not yet given, a wrong code — and each carries its own sentence. All
   * three used to be swallowed here and replaced with "Not signed in.", so a
   * wrong password said nothing useful and an account with a second factor
   * was never asked for its code: it could not sign in at all.
   */
  if (res.status === 401 && !rawPath.startsWith("/api/login")) {
    // A session that expired while a tab sat open should return the operator to
    // the password prompt, not paint every panel with an error.
    window.dispatchEvent(new Event("tnui:signed-out"));
    throw new ApiError("Not signed in.", 401);
  }
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    // A proxy in front of the console answered instead of the console, with
    // its own page. "Unexpected token <" helps nobody.
    throw new ApiError(
      res.ok
        ? "The console sent an answer that could not be read."
        : `The request did not reach the console (${res.status}). If it is behind a proxy or tunnel, check that first.`,
      res.status,
    );
  }
  if (!res.ok) throw new ApiError(String(body.error ?? `Request failed (${res.status}).`), res.status, body);
  return body as T;
}

export const get = <T>(path: string) => request<T>(path);

const withBody =
  (method: string) =>
  <T>(path: string, body?: unknown) =>
    request<T>(path, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

export const post = withBody("POST");
export const put = withBody("PUT");
export const del = withBody("DELETE");

export interface Job {
  id: number;
  method: string;
  state: "WAITING" | "RUNNING" | "SUCCESS" | "FAILED" | "ABORTED";
  progress: { percent?: number; description?: string };
  error: string | null;
}

/**
 * Follow a long operation to its end.
 *
 * Installing an app or building a pool takes minutes, so the request that
 * starts one returns only an id. Polling here means the button can show real
 * progress and, more importantly, report the NAS's own failure text instead of
 * appearing to have worked.
 */
export function watchJob(jobId: number, onUpdate: (j: Job) => void): () => void {
  // An object, so the loop reads a value something else is seen to change.
  const run = { stopped: false };
  let misses = 0;
  (async () => {
    while (!run.stopped) {
      try {
        const j = await get<Job>(`/api/jobs/${jobId}`);
        misses = 0;
        if (run.stopped) return;
        onUpdate(j);
        if (["SUCCESS", "FAILED", "ABORTED"].includes(j.state)) return;
      } catch (e) {
        // A transient failure while the NAS is busy is not the job failing —
        // but a minute of nothing else is not transient, and a signed-out tab
        // will never hear back. Say so rather than showing "starting…" forever.
        misses += 1;
        const signedOut = e instanceof ApiError && e.status === 401;
        if (signedOut || misses >= 40) {
          onUpdate({
            id: jobId,
            method: "",
            state: "FAILED",
            progress: {},
            error: signedOut
              ? "You were signed out while this was running. It may still be going on the NAS."
              : "The console lost track of this. It may still be running on the NAS; check there before trying again.",
          });
          return;
        }
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  })();
  return () => {
    run.stopped = true;
  };
}

/**
 * What failed to load, kept where the shared error banner can find it.
 *
 * Every page already hands its resource's error to ErrorBanner as a sentence.
 * With the NAS off that sentence was all there was: "the NAS is not reachable"
 * over an otherwise empty page, and nothing to press. Rather than teach forty
 * pages to pass a retry along, each resource writes its failure down here, and
 * the banner recognises the sentence it was given and offers to ask again.
 */
export interface LoadFailure {
  message: string;
  /** The NAS, rather than the request, is what went wrong. */
  offline: boolean;
  /** An earlier answer is still on screen, so the page is not empty. */
  stale: boolean;
}

const failures = new Map<symbol, LoadFailure>();
const reloaders = new Map<symbol, () => Promise<void>>();
const watchers = new Set<() => void>();
let nasDown = false;
let revision = 0;

function changed(): void {
  revision += 1;
  for (const fn of watchers) fn();
}

/**
 * Whether a failed request means the NAS itself is not there.
 *
 * The status alone does not say: the console answers 502 for "not reachable",
 * but a socket that dropped mid-call says "not connected to the NAS" and goes
 * out as a 400. A request that never reached the console has no status at all.
 */
export function looksOffline(e: unknown): boolean {
  const status = e instanceof ApiError ? e.status : 0;
  const message = e instanceof Error ? e.message : String(e);
  // Sent as a 502 too, but a console with no server has nothing to wait for.
  if (status === 401 || status === 403 || /no TrueNAS server/i.test(message)) return false;
  if (status === 0 || status >= 502) return true;
  return /not reachable|not connected to the NAS|stopped answering|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH/i.test(message);
}

/**
 * What the banner should make of the sentence it was handed.
 *
 * Null when it is not a resource's failure — a refused action, a warning — or
 * when the page still has an earlier answer to show: stale data stays up with
 * the plain sentence above it, as before. Otherwise the page is empty, and
 * `offline` says whether to name the NAS as the reason.
 */
export function loadFailureFor(
  known: Iterable<LoadFailure>,
  message: unknown,
  down: boolean,
): { offline: boolean } | null {
  if (typeof message !== "string") return null;
  // Several resources fail with the same sentence when the NAS goes; one of
  // them having nothing to show is enough to make the page an empty one.
  const empty = [...known].filter((f) => f.message === message && !f.stale);
  return empty.length ? { offline: down || empty.some((f) => f.offline) } : null;
}

/** Ask again for everything that failed. One Retry serves the whole page. */
export async function retryFailed(): Promise<void> {
  const again = [...failures.keys()].map((k) => reloaders.get(k)?.());
  await Promise.all(again);
}

/**
 * The shell's word on whether the NAS is answering, from its health poll.
 *
 * When it comes back, whatever failed is asked for again: a resource loaded
 * once and never polled would otherwise show its error until the page was
 * left and returned to.
 */
export function setNasAnswering(answering: boolean): void {
  if (nasDown === !answering) return;
  nasDown = !answering;
  changed();
  if (answering) void retryFailed();
}

const watch = (fn: () => void) => {
  watchers.add(fn);
  return () => void watchers.delete(fn);
};

/** For ErrorBanner: is this sentence a resource that failed with nothing to show? */
export function useLoadFailure(message: unknown): { offline: boolean } | null {
  // The revision is the snapshot, so a change here redraws the banner; the
  // answer itself is worked out fresh from what is written down.
  useSyncExternalStore(watch, () => revision);
  return loadFailureFor(failures.values(), message, nasDown);
}

/**
 * Load a resource and keep it fresh.
 *
 * Refreshes are silent: replacing the panel with a spinner every few seconds
 * makes a dashboard unreadable, so only the very first load shows one.
 */
export function useResource<T>(path: string, intervalMs = 10_000) {
  const [data, setData] = useState<T | null>(null);
  /*
   * The path the hook is showing *now*. One shared "alive" flag was not enough:
   * changing the path re-armed it, so a slow answer for the old path arrived,
   * found the flag true and was shown under the new one. In the file browser
   * that was folder A's contents under folder B's name, with Upload and New
   * folder aimed at B.
   *
   * Everything below is remembered together with the path it was for, so
   * "loading" and "error" are read off rather than reset by hand each time the
   * path changes.
   */
  const current = useRef<string | null>(path);
  const [shownFor, setShownFor] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ path: string; message: string } | null>(null);
  const [settled, setSettled] = useState<string | null>(null);
  // This resource's line in the list of what failed, and the path it last
  // loaded: a failure after that is a refresh that failed, not an empty page.
  const [key] = useState(() => Symbol(path));
  const loaded = useRef<string | null>(null);

  const reload = useCallback(async () => {
    // An empty path means "not wanted yet" — cards that can show history only
    // fetch it once somebody asks for it.
    if (!path) return;
    const asked = path;
    try {
      const next = await get<T>(asked);
      if (current.current !== asked) return;
      loaded.current = asked;
      if (failures.delete(key)) changed();
      setData(next);
      setShownFor(asked);
      setFailed(null);
    } catch (e) {
      if (current.current !== asked) return;
      const message = e instanceof Error ? e.message : String(e);
      failures.set(key, { message, offline: looksOffline(e), stale: loaded.current === asked });
      changed();
      setFailed({ path: asked, message });
    } finally {
      if (current.current === asked) setSettled(asked);
    }
  }, [path, key]);

  useEffect(() => {
    current.current = path;
    // Asked for in a microtask: the answer sets state, and an effect is no
    // place to do that from directly.
    queueMicrotask(() => {
      if (current.current === path) void reload();
    });
    const t = intervalMs ? setInterval(() => void reload(), intervalMs) : null;
    reloaders.set(key, reload);
    return () => {
      current.current = null;
      if (t) clearInterval(t);
      reloaders.delete(key);
      if (failures.delete(key)) changed();
    };
  }, [reload, intervalMs, path, key]);

  return {
    // What was loaded for another path is not this path's data.
    data: shownFor === path ? data : null,
    error: failed?.path === path ? failed.message : null,
    loading: Boolean(path) && settled !== path,
    reload,
  };
}

export interface Realtime {
  cpu?: { cpu?: { usage: number; temp: number | null } } & Record<
    string,
    { usage: number; temp: number | null } | undefined
  >;
  memory?: { physical_memory_total: number; physical_memory_available: number; arc_size: number };
  interfaces?: Record<string, { link_state: string; received_bytes_rate: number; sent_bytes_rate: number }>;
  disks?: { read_bytes: number; write_bytes: number; read_ops: number; write_ops: number; busy: number };
}

const HISTORY = 60;

/**
 * The live feed, plus a minute of history for the sparklines.
 *
 * History is kept here rather than in each chart so that moving between pages
 * does not reset the graphs to a single point.
 */
export function useRealtime() {
  const [now, setNow] = useState<Realtime | null>(null);
  const [live, setLive] = useState(false);
  // One object for the life of the hook, added to in place. State rather than
  // a ref only so that it may be read while rendering.
  const [history] = useState<{ cpu: number[]; mem: number[]; rx: number[]; tx: number[] }>(() => ({
    cpu: [],
    mem: [],
    rx: [],
    tx: [],
  }));

  useEffect(() => {
    let source: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const open = () => {
      source = new EventSource(withConn("/api/stream"));
      source.onopen = () => setLive(true);
      source.onmessage = (ev) => {
        let r: Realtime;
        try {
          r = JSON.parse(ev.data) as Realtime;
        } catch {
          // A keep-alive or a cut-off frame: not a reading, and not a reason
          // to take the page down.
          return;
        }
        if (!r || typeof r !== "object") return;
        setNow(r);
        const h = history;
        const push = (arr: number[], v: number) => {
          arr.push(v);
          if (arr.length > HISTORY) arr.shift();
        };
        push(h.cpu, r.cpu?.cpu?.usage ?? 0);
        const m = r.memory;
        push(h.mem, m ? ((m.physical_memory_total - m.physical_memory_available) / m.physical_memory_total) * 100 : 0);
        const nics = Object.values(r.interfaces ?? {});
        push(
          h.rx,
          nics.reduce((s, n) => s + n.received_bytes_rate, 0),
        );
        push(
          h.tx,
          nics.reduce((s, n) => s + n.sent_bytes_rate, 0),
        );
      };
      source.onerror = () => {
        setLive(false);
        source?.close();
        // EventSource retries on its own, but not after the server closes the
        // stream cleanly on restart — so the reconnect is explicit.
        retry = setTimeout(open, 3000);
      };
    };

    open();
    return () => {
      source?.close();
      if (retry) clearTimeout(retry);
    };
  }, [history]);

  return { now, live, history };
}

/* ------------------------------------------------------------ formatting */

export function bytes(n: number | null | undefined, digits = 1): string {
  if (n === null || n === undefined || Number.isNaN(n)) return "—";
  if (n === 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  const i = Math.min(Math.floor(Math.log(Math.abs(n)) / Math.log(1024)), units.length - 1);
  const v = n / 1024 ** i;
  return `${v.toFixed(i === 0 ? 0 : v >= 100 ? 0 : digits)} ${units[i]}`;
}

export function rate(bytesPerSecond: number | null | undefined): string {
  if (!bytesPerSecond) return "0 B/s";
  return `${bytes(bytesPerSecond, 1)}/s`;
}

export function duration(seconds: number | string | null | undefined): string {
  if (typeof seconds === "string") return seconds.split(".")[0];
  if (!seconds) return "—";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

export function when(ms: number | null | undefined): string {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  const mins = Math.round(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}

/**
 * The same moment as a date and time, for where "2d ago" is not enough.
 *
 * `when` rounds: thirty-six hours reads as "2d ago", which is no way to choose
 * between two snapshots to roll back to. Shown beside it, or as a tooltip.
 */
export function whenExact(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Capacity colouring, shared so every bar in the UI agrees on what "full" means. */
export function level(pct: number): "" | "warn" | "bad" {
  if (pct >= 90) return "bad";
  if (pct >= 75) return "warn";
  return "";
}

/* -------------------------------------------------------------- uploading */

export interface UploadHandle {
  promise: Promise<void>;
  abort: () => void;
}

/**
 * Send one file, with progress.
 *
 * XMLHttpRequest rather than fetch, for one reason: fetch cannot report upload
 * progress at all. A bar built on it would advance on a timer and tell the
 * operator something the browser does not actually know — which is worse than
 * no bar, because it looks like information.
 *
 * The file is sent as the raw body. The console's server wraps it in the
 * multipart form the NAS wants; wrapping it here too would nest one multipart
 * body inside another and store the inner headers as file content.
 *
 * The XHR is injectable so this can be tested without a DOM.
 */
export function uploadFile(
  dir: string,
  file: File,
  onProgress: (sent: number, total: number) => void,
  xhrFactory: () => XMLHttpRequest = () => new XMLHttpRequest(),
): UploadHandle {
  const xhr = xhrFactory();
  const query = `path=${encodeURIComponent(dir)}&name=${encodeURIComponent(file.name)}`;
  xhr.open("POST", withConn(`/api/files/upload?${query}`));
  xhr.setRequestHeader("content-type", "application/octet-stream");

  const promise = new Promise<void>((resolve, reject) => {
    xhr.upload.onprogress = (e) => onProgress(e.loaded, e.total);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
        return;
      }
      let message = `Upload failed (${xhr.status}).`;
      try {
        const body = JSON.parse(xhr.responseText || "{}") as { error?: string };
        if (body.error) message = body.error;
      } catch {
        /*
         * An HTML error page, not the console's JSON — which means something
         * between here and the console answered instead of the console. Saying
         * so is more use than the number alone: it points at the proxy rather
         * than at the NAS, and those need different people to fix them.
         */
        if (xhr.status >= 500) {
          message =
            `Upload failed (${xhr.status}), and the reply did not come from the console — ` +
            "something in between answered instead. If this is behind a tunnel or reverse proxy, " +
            "check its upload size limit and timeout.";
        }
      }
      reject(new ApiError(message));
    };
    xhr.onerror = () => reject(new ApiError("The connection to the console dropped."));
    xhr.onabort = () => reject(new ApiError("Upload cancelled."));
  });

  // Sent only once the handlers are attached: an XHR that finished in between
  // would fire into nothing and the promise would never settle.
  xhr.send(file);

  return { promise, abort: () => xhr.abort() };
}

/* -------------------------------------------------------------- searching */

export interface SearchHit {
  path: string;
  name: string;
  dir: string;
}

export interface SearchHandlers {
  hit: (h: SearchHit) => void;
  done: (r: { count: number; truncated: boolean }) => void;
  failed: (message: string) => void;
}

/**
 * Start a search. Returns the function that stops it.
 *
 * EventSource, like the live figures on Home: the server sends hits as it
 * finds them, so a result near the top of the tree appears at once instead of
 * after the whole pool has been walked.
 */
export function searchFiles(root: string, query: string, on: SearchHandlers): () => void {
  const url = withConn(`/api/files/search?root=${encodeURIComponent(root)}&q=${encodeURIComponent(query)}`);
  const source = new EventSource(url);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    source.close();
  };

  source.addEventListener("hit", (e) => on.hit(JSON.parse((e as MessageEvent).data) as SearchHit));
  source.addEventListener("done", (e) => {
    on.done(JSON.parse((e as MessageEvent).data) as { count: number; truncated: boolean });
    // The server has said its piece. Without closing, EventSource sees the
    // stream end, decides it dropped, and reconnects — running the whole
    // search a second time.
    close();
  });
  source.addEventListener("failed", (e) => {
    on.failed((JSON.parse((e as MessageEvent).data) as { error: string }).error);
    close();
  });
  source.onerror = () => {
    // Fires on a clean close too, so it must not report a failure after done
    // has already been delivered.
    if (closed) return;
    on.failed("The search connection dropped.");
    close();
  };

  return close;
}
