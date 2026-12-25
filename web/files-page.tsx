import { useEffect, useMemo, useRef, useState } from "react";
import { bytes, get, post, rate, searchFiles, type SearchHit, uploadFile, useResource, withConn } from "./api";
import { Card, Empty, ErrorBanner, Loading } from "./components";
import { DangerConfirm, Field, Input, JobProgress, Modal, useSubmit } from "./ui";
import { PermissionsModal } from "./permissions";
import { RecycleBin } from "./recycle-bin";
import { clashingNames, nextFreeName } from "./upload-names";
import { ShareFolder } from "./shares";

/**
 * Whether a query is worth walking a pool for: two characters, or one that is
 * not a plain letter — a single 中 or £ is a whole word. The server holds the
 * same rule; this only decides whether the offer is shown.
 */
const worthSearching = (q: string): boolean => {
  const letters = [...q];
  return letters.length >= 2 || (letters.length === 1 && q.codePointAt(0)! > 0x7f);
};

/**
 * The file browser.
 *
 * Lifted out of pages3.tsx, which held this alongside Settings, Users and the
 * app catalog — four unrelated pages sharing a file because there was nowhere
 * obvious to put a new one. Nothing here changed in the move except that Entry
 * became exported, since it describes what the API returns and other modules
 * now need to name it.
 */

/* ------------------------------------------------------------------ files */

export interface Entry {
  name: string;
  path: string;
  type: string;
  size: number;
  mode: number;
  uid: number;
  gid: number;
  isMountpoint: boolean;
  kind: "dir" | "bin" | "image" | "video" | "audio" | "pdf" | "text" | "other";
}

/** Rename one file or folder in place. */
function RenameEntry({ entry, onClose, onDone }: { entry: Entry; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(entry.name);

  const { busy, error, submit } = useSubmit(async () => {
    await post("/api/files/rename", { path: entry.path, name: name.trim() });
    onDone();
  });

  const unchanged = name.trim() === entry.name;

  return (
    <Modal
      title={`Rename ${entry.type === "DIRECTORY" ? "folder" : "file"}`}
      subtitle={entry.path}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || !name.trim() || unchanged}
            onClick={() => void submit(undefined as void)}
          >
            {busy ? "Renaming…" : "Rename"}
          </button>
        </>
      }
    >
      <Field label="New name" hint="No slashes — this renames it where it is.">
        <Input
          value={name}
          onChange={(e) => setName(e.target.value.replace(/\//g, ""))}
          onKeyDown={(e) => {
            if (e.key === "Enter" && name.trim() && !unchanged) void submit(undefined as void);
          }}
          autoFocus
        />
      </Field>
      <p className="modal-text">An existing file with that name is never overwritten — the rename fails instead.</p>
      {error && <ErrorBanner>{error}</ErrorBanner>}
    </Modal>
  );
}

/**
 * Choose where something goes.
 *
 * Dragging onto a folder only reaches folders that are on screen, and only
 * with a mouse. This walks to any folder, with buttons.
 */
function MoveEntry({ entry, onClose, onMove }: { entry: Entry; onClose: () => void; onMove: (to: string) => void }) {
  const home = entry.path.split("/").slice(0, -1).join("/") || "/mnt";
  const [dir, setDir] = useState(home);
  const { data, error, loading } = useResource<{ parent: string | null; entries: Entry[] }>(
    `/api/files?path=${encodeURIComponent(dir)}`,
    0,
  );
  const folders = (data?.entries ?? []).filter((e) => e.type === "DIRECTORY" && e.kind !== "bin");
  // Not into itself, not into its own inside, and not to where it already is.
  const allowed = dir !== home && dir !== "/mnt" && dir !== entry.path && !dir.startsWith(`${entry.path}/`);

  return (
    <Modal
      title={`Move ${entry.name}`}
      subtitle={`Into ${dir}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={!allowed} onClick={() => onMove(dir)}>
            Move here
          </button>
        </>
      }
    >
      {error && <ErrorBanner>{error}</ErrorBanner>}
      <div style={{ maxHeight: "46vh", overflowY: "auto", marginBottom: 12 }}>
        {data?.parent && (
          <button className="search-hit" onClick={() => setDir(data.parent!)}>
            <span className="search-hit-name">↑ Up</span>
            <span className="search-hit-dir mono">{data.parent}</span>
          </button>
        )}
        {loading && !data && <Loading rows={3} />}
        {folders.map((f) => (
          <button
            key={f.path}
            className="search-hit"
            disabled={f.path === entry.path}
            onClick={() => setDir(f.path)}
            title={f.path}
          >
            <span className="search-hit-name">{f.name}</span>
            <span className="search-hit-dir mono">{f.isMountpoint ? "dataset" : "folder"}</span>
          </button>
        ))}
        {data && !folders.length && <Empty>No folders in here.</Empty>}
      </div>
      <p className="modal-text">
        Nothing with the same name is ever replaced — the move is refused instead. Into another dataset it is a copy,
        which takes as long as the item is large.
      </p>
    </Modal>
  );
}

type SortKey = "name" | "size" | "kind";

interface UploadJob {
  id: number;
  name: string;
  /** The folder it is going into — the one open when it was dropped, not the one open now. */
  dir: string;
  total: number;
  sent: number;
  state: "queued" | "sending" | "done" | "failed" | "cancelled";
  /** Bytes a second, measured as it goes: bytes alone cannot say whether this will take all night. */
  speed: number;
  error?: string;
  handle?: { abort: () => void };
}

/** One file waiting its turn. */
interface Queued {
  id: number;
  file: File;
  dir: string;
  /** Replace what is there. Said to the server, which otherwise refuses. */
  overwrite: boolean;
}

interface Failure {
  path: string;
  error: string;
}

/** What a delete or a move answers with: what is done, and — if it is still going — how to ask. */
interface OpAnswer {
  failed: Failure[];
  pending?: string;
  total?: number;
}

/**
 * Wait for a delete or a move that outlived the request that started it.
 *
 * The server answers after a few seconds whatever happens, because a copy
 * between datasets can take an hour and a request cannot. If the work is not
 * over it says so, and this asks until it is.
 */
async function finished(
  first: OpAnswer & { moved?: string[]; binned?: string[] },
  onProgress: (done: number, total: number) => void,
): Promise<Failure[]> {
  if (!first.pending) return first.failed;
  for (;;) {
    await new Promise((r) => setTimeout(r, 1500));
    const op = await get<{ total: number; done: string[]; failed: Failure[]; finished: boolean }>(
      `/api/files/ops?id=${encodeURIComponent(first.pending)}`,
    );
    onProgress(op.done.length + op.failed.length, op.total);
    if (op.finished) return op.failed;
  }
}

/** An XMLHttpRequest that adds `overwrite=1` to where it is sent. */
function overwriting(): XMLHttpRequest {
  const xhr = new XMLHttpRequest();
  const open = xhr.open.bind(xhr) as (method: string, url: string) => void;
  xhr.open = ((method: string, url: string) => open(method, `${url}&overwrite=1`)) as typeof xhr.open;
  return xhr;
}

export function FilesPage() {
  const [path, setPathOnly] = useState("/mnt");
  const { data, error, loading, reload } = useResource<{
    path: string;
    parent: string | null;
    space: { source: string; total: number; free: number } | null;
    canMove: boolean;
    entries: Entry[];
  }>(`/api/files?path=${encodeURIComponent(path)}`, 0);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [preview, setPreview] = useState<Entry | null>(null);
  const [gallery, setGallery] = useState(false);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<SortKey>("name");
  const [desc, setDesc] = useState(false);
  const [renaming, setRenaming] = useState<Entry | null>(null);
  const [permsFor, setPermsFor] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Entry | null>(null);
  const [showBin, setShowBin] = useState(false);
  const [sharing, setSharing] = useState<string | null>(null);
  const [permJobs, setPermJobs] = useState<Array<{ id: number; label: string }>>([]);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [movingEntry, setMovingEntry] = useState<Entry | null>(null);
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const [uploadOver, setUploadOver] = useState(false);
  const [clash, setClash] = useState<{ files: File[]; names: string[]; dir: string; present: string[] } | null>(null);
  const nextJobId = useRef(1);
  const queue = useRef<Queued[]>([]);
  const pumping = useRef(false);
  const picker = useRef<HTMLInputElement>(null);
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [cut, setCut] = useState<"time" | "count" | null>(null);
  const stopRef = useRef<null | (() => void)>(null);

  const canMove = data?.canMove ?? false;

  /**
   * Move things into a folder, by whichever way it was asked for.
   *
   * Dragging is one way; the Move button is the other, for a keyboard and for
   * a touch screen, neither of which can drag.
   */
  async function moveItems(from: string[], targetDir: string) {
    if (!from.length) return;
    setMoving("Moving…");
    setMoveError(null);
    try {
      const r = await post<OpAnswer & { moved: string[] }>("/api/files/move", { from, to: targetDir });
      // Still going: between datasets a move is a copy of every byte.
      if (r.pending) setMoving("Moving — this is a copy between datasets, and it carries on if you leave this page.");
      const failed = await finished(r, (done, total) => total > 1 && setMoving(`Moving… ${done} of ${total}`));
      if (failed.length) {
        setMoveError(failed.map((f) => `${f.path.split("/").pop()}: ${f.error}`).join(" · "));
      }
      await reload();
    } catch (e) {
      setMoveError(e instanceof Error ? e.message : String(e));
    } finally {
      setMoving(null);
    }
  }

  /**
   * Drop something onto a folder.
   *
   * The dragged paths travel in the drag payload rather than in component
   * state, so a drag that starts in this window and ends somewhere else simply
   * does nothing instead of moving a file on a stale selection.
   */
  function drop(targetDir: string, ev: React.DragEvent) {
    ev.preventDefault();
    setDragOver(null);
    let from: string[] = [];
    try {
      from = JSON.parse(ev.dataTransfer.getData("application/x-tnui-paths") || "[]");
    } catch {
      return;
    }
    void moveItems(from, targetDir);
  }

  const dragProps = (e: Entry) =>
    canMove
      ? {
          draggable: true,
          onDragStart: (ev: React.DragEvent) => {
            ev.dataTransfer.setData("application/x-tnui-paths", JSON.stringify([e.path]));
            ev.dataTransfer.effectAllowed = "move";
          },
        }
      : {};

  /**
   * The pool this folder sits in — the natural scope for "search everywhere".
   *
   * Not /mnt: searching every pool means walking every disk in the machine to
   * answer a question that is almost always about one of them.
   */
  const poolRoot = useMemo(() => {
    const parts = path.split("/").filter(Boolean);
    return parts.length >= 2 ? `/${parts[0]}/${parts[1]}` : "/mnt";
  }, [path]);

  function startSearch(root: string) {
    stopRef.current?.();
    setHits([]);
    setCut(null);
    setSearching(true);
    stopRef.current = searchFiles(root, filter.trim(), {
      hit: (h) => setHits((prev) => [...(prev ?? []), h]),
      done: (r) => {
        setSearching(false);
        // Why it stopped short, when it did. Older servers only say that it did.
        const why = (r as { cut?: "time" | "count" | null }).cut;
        setCut(why ?? (r.truncated ? "count" : null));
      },
      failed: (message) => {
        setSearching(false);
        setMoveError(message);
      },
    });
  }

  function clearSearch() {
    stopRef.current?.();
    stopRef.current = null;
    setSearching(false);
    setHits(null);
  }

  /*
   * A result list belongs to the folder it was started from.
   *
   * Without this, walking into a folder leaves the previous search's results
   * on screen over a different directory, and the stream keeps running against
   * a root nobody is looking at any more. Every way of changing folder goes
   * through here.
   */
  function setPath(next: string) {
    clearSearch();
    setPathOnly(next);
  }

  // And when the page itself goes: a search nobody can see should stop.
  useEffect(() => () => stopRef.current?.(), []);

  const patch = (id: number, change: Partial<UploadJob>) =>
    setJobs((j) => j.map((x) => (x.id === id ? { ...x, ...change } : x)));

  /**
   * Upload one file at a time.
   *
   * Serial rather than parallel: a NAS write is disk-bound, so six at once
   * finish no sooner in total and make every individual bar crawl. One at a
   * time also means Cancel stops the thing the operator is looking at.
   *
   * One queue for the page, not one per drop. A second drop while the first
   * was still going used to start a second loop beside it, and the two then
   * ran in parallel after all.
   */
  async function pump() {
    if (pumping.current) return;
    pumping.current = true;
    const touched = new Set<string>();
    try {
      for (let next = queue.current.shift(); next; next = queue.current.shift()) {
        const { id, file, dir, overwrite } = next;
        const started = Date.now();
        const handle = uploadFile(
          dir,
          file,
          (sent, total) => patch(id, { sent, total, speed: sent / Math.max(0.5, (Date.now() - started) / 1000) }),
          overwrite ? overwriting : undefined,
        );
        patch(id, { state: "sending", handle });
        touched.add(dir);
        try {
          await handle.promise;
          patch(id, { state: "done", sent: file.size, handle: undefined });
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          patch(id, { state: /cancel/i.test(message) ? "cancelled" : "failed", error: message, handle: undefined });
        }
      }
    } finally {
      pumping.current = false;
    }
    await reload();
  }

  function enqueue(files: File[], dir: string, replace: Set<string>) {
    const added = files.map((file) => ({ id: nextJobId.current++, file, dir, overwrite: replace.has(file.name) }));
    queue.current.push(...added);
    setJobs((j) => [
      ...j,
      ...added.map((a) => ({
        id: a.id,
        name: a.file.name,
        dir,
        total: a.file.size,
        sent: 0,
        speed: 0,
        state: "queued" as const,
      })),
    ]);
    void pump();
  }

  /** Stop one upload: the one in flight is aborted, one still waiting is taken out of the line. */
  function cancel(job: UploadJob) {
    if (job.state === "sending") {
      job.handle?.abort();
      return;
    }
    queue.current = queue.current.filter((q) => q.id !== job.id);
    patch(job.id, { state: "cancelled", error: "Cancelled before it started." });
  }

  const uploading = jobs.some((j) => j.state === "sending" || j.state === "queued");

  /*
   * Closing the tab ends an upload, and nothing said so: the bar was simply
   * gone, with part of a file on the NAS. The browser's own "leave this
   * page?" is the only thing a page is allowed to put in the way.
   */
  useEffect(() => {
    if (!uploading) return;
    const warn = (ev: BeforeUnloadEvent) => {
      ev.preventDefault();
      ev.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [uploading]);

  /**
   * Ask before any bytes move, rather than after.
   *
   * Against the folder as it is now. The listing on screen was loaded when
   * the folder was opened, and a file that arrived since — over a share, from
   * an upload a minute ago — was not in it; what is already waiting in the
   * queue for this folder counts too.
   */
  async function begin(files: File[]) {
    const dir = path;
    let present = (data?.entries ?? []).map((e) => e.name);
    try {
      const fresh = await get<{ entries: Entry[] }>(`/api/files?path=${encodeURIComponent(dir)}`);
      present = fresh.entries.map((e) => e.name);
    } catch {
      /* The listing on screen will have to do; the server checks again anyway. */
    }
    present = [...present, ...queue.current.filter((q) => q.dir === dir).map((q) => q.file.name)];
    const names = clashingNames(
      files.map((f) => f.name),
      present,
    );
    if (names.length) setClash({ files, names, dir, present });
    else enqueue(files, dir, new Set());
  }

  /** Replace, keep both, or skip — applied to every clashing file in the drop. */
  function resolveClash(how: "replace" | "both" | "skip") {
    if (!clash) return;
    const clashed = new Set(clash.names);
    let files = clash.files;
    if (how === "skip") {
      files = files.filter((f) => !clashed.has(f.name));
    } else if (how === "both") {
      const taken = new Set(clash.present);
      files = files.map((f) =>
        clashed.has(f.name) ? new File([f], nextFreeName(f.name, taken), { type: f.type }) : f,
      );
    }
    setClash(null);
    if (files.length) enqueue(files, clash.dir, how === "replace" ? clashed : new Set());
  }

  /*
   * An upload drop and a move drop share this page.
   *
   * They are told apart by payload: a drag that started inside the browser
   * carries application/x-tnui-paths and is a move, handled by dropProps
   * below. A drag from the desktop carries Files. Checking the payload rather
   * than a mode flag means neither can swallow the other's drop.
   */
  const uploadDropProps = {
    onDragOver: (ev: React.DragEvent) => {
      if (!ev.dataTransfer.types.includes("Files")) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "copy";
      setUploadOver(true);
    },
    onDragLeave: () => setUploadOver(false),
    onDrop: (ev: React.DragEvent) => {
      if (!ev.dataTransfer.types.includes("Files")) return;
      ev.preventDefault();
      setUploadOver(false);
      const dropped = Array.from(ev.dataTransfer.files);
      // A folder arrives as a zero-size entry with no type. Uploading that
      // would silently create an empty file named after the folder.
      const folders = dropped.filter((f) => !f.type && f.size === 0);
      if (folders.length) setMoveError("Dropping a folder is not supported yet — drop the files inside it.");
      const usable = dropped.filter((f) => !folders.includes(f));
      if (usable.length) void begin(usable);
    },
  };

  const dropProps = (dir: string) =>
    canMove
      ? {
          onDragOver: (ev: React.DragEvent) => {
            if (!ev.dataTransfer.types.includes("application/x-tnui-paths")) return;
            ev.preventDefault();
            ev.dataTransfer.dropEffect = "move" as const;
            setDragOver(dir);
          },
          onDragLeave: () => setDragOver((d) => (d === dir ? null : d)),
          onDrop: (ev: React.DragEvent) => drop(dir, ev),
        }
      : {};

  // Only previewable files take part in next/previous, so arrowing through a
  // photo folder does not stop dead on a stray .txt.
  const viewable = (data?.entries ?? []).filter((e) => e.kind !== "dir" && e.kind !== "other");
  const images = (data?.entries ?? []).filter((e) => e.kind === "image");

  const crumbs = useMemo(() => {
    const parts = path.split("/").filter(Boolean);
    return parts.map((p, i) => ({ label: p, path: "/" + parts.slice(0, i + 1).join("/") }));
  }, [path]);

  const rows = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    const list = (data?.entries ?? []).filter((e) => !needle || e.name.toLowerCase().includes(needle));
    const dir = (e: Entry) => e.type === "DIRECTORY";
    const bin = (e: Entry) => e.kind === "bin";
    return [...list].sort((a, b) => {
      /*
       * The bin last, always.
       *
       * It is named ".recycle", so a plain sort puts it at the very top, above
       * everything somebody actually came here for. It belongs in the listing
       * — that is the point of showing it — but at the bottom, the way a
       * wastebasket sits at the end of a desk rather than in the middle of it.
       */
      if (bin(a) !== bin(b)) return bin(a) ? 1 : -1;
      // Folders stay above files whichever way the sort points — a listing
      // that interleaves them is harder to scan, not more sorted.
      if (dir(a) !== dir(b)) return dir(a) ? -1 : 1;
      const by =
        sort === "size"
          ? (a.size ?? 0) - (b.size ?? 0)
          : sort === "kind"
            ? a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name)
            : a.name.localeCompare(b.name, undefined, { numeric: true });
      return desc ? -by : by;
    });
  }, [data, filter, sort, desc]);

  const {
    busy,
    error: mkErr,
    submit,
    setError: setMkErr,
  } = useSubmit(async () => {
    await post("/api/files/mkdir", { path, name: newName.trim() });
    setCreating(false);
    setNewName("");
    await reload();
  });

  /* The bin opens its own view rather than the tree of timestamped mirror
     folders it is made of; a folder is walked into; a file is previewed if
     the browser can show it. */
  function openEntry(e: Entry) {
    if (e.kind === "bin") setShowBin(true);
    else if (e.type === "DIRECTORY") setPath(e.path);
    else if (e.kind !== "other") setPreview(e);
  }

  const folders = rows.filter((e) => e.type === "DIRECTORY").length;
  const files = rows.length - folders;
  const heading = (key: SortKey, label: string) => (
    <button
      className={`col-head ${sort === key ? "on" : ""}`}
      onClick={() => {
        if (sort === key) setDesc((d) => !d);
        else {
          setSort(key);
          setDesc(false);
        }
      }}
    >
      {label}
      {sort === key ? (desc ? " ↓" : " ↑") : ""}
    </button>
  );

  return (
    <>
      <div className="page-head">
        <div>
          <h1>My files</h1>
          <div className="page-sub">
            {data
              ? `${folders} folder${folders === 1 ? "" : "s"} · ${files} file${files === 1 ? "" : "s"}` +
                (data.space ? ` · ${bytes(data.space.free)} free on ${data.space.source}` : "") +
                (data.canMove ? " · drag items onto a folder to move them" : "")
              : " "}
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <Input
            style={{ maxWidth: 190 }}
            placeholder="Filter…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          {images.length > 0 && (
            <button className="btn" style={{ flex: "none", padding: "8px 16px" }} onClick={() => setGallery((g) => !g)}>
              {gallery ? "List" : `Gallery (${images.length})`}
            </button>
          )}
          {/* A real button, so it can be reached and pressed from a keyboard.
              It used to be a label around a hidden input, which a mouse could
              click and the Tab key could not find. */}
          <button className="btn" style={{ flex: "none", padding: "8px 16px" }} onClick={() => picker.current?.click()}>
            Upload
          </button>
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              if (e.target.files?.length) void begin(Array.from(e.target.files));
              // So the same file can be picked twice running: without this
              // the change event does not fire the second time.
              e.target.value = "";
            }}
          />
          <button
            className="btn primary"
            style={{ flex: "none", padding: "8px 16px" }}
            onClick={() => {
              setMkErr(null);
              setCreating(true);
            }}
          >
            New folder
          </button>
        </div>
      </div>

      {error && <ErrorBanner>{error}</ErrorBanner>}
      {moveError && <ErrorBanner>{moveError}</ErrorBanner>}
      {moving && (
        <div className="job" style={{ marginBottom: 14 }} role="status">
          <span className="job-label">{moving}</span>
        </div>
      )}

      <div className={uploadOver ? "files-drop-over" : undefined} {...uploadDropProps}>
        <Card>
          <div className="file-bar">
            <div className="crumbs">
              <button onClick={() => setPath("/mnt")}>mnt</button>
              {crumbs.slice(1).map((c) => (
                <span key={c.path} style={{ display: "contents" }}>
                  <span>/</span>
                  <button onClick={() => setPath(c.path)}>{c.label}</button>
                </span>
              ))}
            </div>
            {data?.parent && (
              <button
                className={`btn ${dragOver === data.parent ? "drop-on" : ""}`}
                style={{ flex: "none", padding: "4px 12px" }}
                onClick={() => setPath(data.parent!)}
                {...dropProps(data.parent)}
                title={canMove ? "Drop here to move up a level" : undefined}
              >
                ↑ Up
              </button>
            )}
          </div>

          {loading && !data ? (
            <Loading rows={5} />
          ) : hits ? (
            <div className="search-results">
              <div className="search-head">
                <strong>
                  {hits.length} {hits.length === 1 ? "result" : "results"}
                </strong>
                {searching && <span className="muted">searching…</span>}
                {/* A capped search that says nothing looks like a finished one,
                  and "there are no more" is a different fact from "I stopped
                  looking". */}
                {cut === "count" && <span className="muted">stopped at 500 results — narrow the search</span>}
                {cut === "time" && (
                  <span className="muted">stopped after a minute, before everything was looked at — narrow it</span>
                )}
                <span style={{ marginLeft: "auto" }}>
                  {searching ? (
                    <button
                      className="link-btn"
                      onClick={() => {
                        stopRef.current?.();
                        setSearching(false);
                      }}
                    >
                      Stop
                    </button>
                  ) : (
                    <button className="link-btn" onClick={clearSearch}>
                      Back to this folder
                    </button>
                  )}
                </span>
              </div>
              {hits.map((h) => (
                <button
                  key={h.path}
                  className="search-hit"
                  onClick={() => {
                    clearSearch();
                    setFilter("");
                    setPath(h.dir);
                  }}
                  title={h.path}
                >
                  <span className="search-hit-name">{h.name}</span>
                  <span className="search-hit-dir mono">{h.dir}</span>
                </button>
              ))}
              {!searching && !hits.length && <Empty>Nothing matched.</Empty>}
            </div>
          ) : gallery ? (
            <div className="gallery">
              {images.map((e) => (
                <button key={e.path} className="thumb" onClick={() => setPreview(e)} title={e.name}>
                  {/* Loaded lazily: a folder can hold hundreds of photos and the
                    NAS would otherwise be asked for all of them at once. */}
                  <img
                    src={withConn(`/api/files/content?path=${encodeURIComponent(e.path)}`)}
                    alt={e.name}
                    loading="lazy"
                  />
                  <span className="thumb-name">{e.name}</span>
                </button>
              ))}
            </div>
          ) : (
            <div>
              {/* One box, two acts. The filter narrows what is already loaded the
                instant it is typed; this offers the slower, wider thing only
                once the query is worth the walk — rather than a second box
                that looks identical and behaves differently. */}
              {worthSearching(filter.trim()) && !hits && (
                <button className="search-wider" onClick={() => startSearch(poolRoot)}>
                  Search all of <span className="mono">{poolRoot}</span> for “{filter.trim()}”
                  {!rows.length && <span className="muted"> — nothing in this folder matches</span>}
                </button>
              )}
              <div className="file-head">
                {heading("name", "Name")}
                {heading("kind", "Kind")}
                {heading("size", "Size")}
                <span>Mode</span>
              </div>

              {rows.map((e) => {
                const isBin = e.kind === "bin";
                const dir = e.type === "DIRECTORY";
                const canOpen = !dir && e.kind !== "other";
                const opens = isBin || dir || canOpen;
                return (
                  <div
                    key={e.path}
                    className={`file-row ${dir || canOpen ? "dir" : ""} ${isBin ? "bin-row" : ""} ${dragOver === e.path ? "drop-on" : ""}`}
                    onClick={() => openEntry(e)}
                    /* Reachable and openable without a mouse. Only when the
                       row itself has the focus: Enter on one of its buttons
                       is that button's, not the row's. */
                    {...(opens
                      ? {
                          role: "button",
                          tabIndex: 0,
                          "aria-label": isBin ? "Recycle bin" : `Open ${e.name}`,
                          onKeyDown: (ev: React.KeyboardEvent) => {
                            if (ev.target !== ev.currentTarget) return;
                            if (ev.key !== "Enter" && ev.key !== " ") return;
                            ev.preventDefault();
                            openEntry(e);
                          },
                        }
                      : {})}
                    {...(isBin ? {} : dragProps(e))}
                    {...(dir && !isBin ? dropProps(e.path) : {})}
                  >
                    {isBin ? <BinIcon /> : dir ? <FolderIcon /> : <KindIcon kind={e.kind} />}
                    <span className="fname">{isBin ? "Recycle bin" : e.name}</span>
                    {e.isMountpoint && !isBin && <span className="pill info">dataset</span>}
                    <span className="fkind">{isBin ? "deleted items" : dir ? "folder" : e.kind}</span>
                    <span className="fmeta">{dir ? "—" : bytes(e.size)}</span>
                    {dir && !isBin && (
                      <button
                        className="btn"
                        style={{ flex: "none", padding: "3px 9px", fontSize: 12 }}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          setPermsFor(e.path);
                        }}
                        title="Who can use this folder"
                      >
                        Access
                      </button>
                    )}
                    {dir && e.isMountpoint && (
                      <button
                        className="btn"
                        style={{ flex: "none", padding: "3px 9px", fontSize: 12 }}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          setSharing(e.path);
                        }}
                        title="Put this folder on the network"
                      >
                        Share
                      </button>
                    )}
                    {canMove && (
                      <button
                        className="btn"
                        style={{ flex: "none", padding: "3px 9px", fontSize: 12 }}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          setRenaming(e);
                        }}
                      >
                        Rename
                      </button>
                    )}
                    {canMove && !isBin && (
                      <button
                        className="btn"
                        style={{ flex: "none", padding: "3px 9px", fontSize: 12 }}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          setMovingEntry(e);
                        }}
                        title="Move to another folder"
                      >
                        Move
                      </button>
                    )}
                    {canMove && (
                      <button
                        className="btn danger"
                        style={{ flex: "none", padding: "3px 9px", fontSize: 12 }}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          setDeleting(e);
                        }}
                        title="Move to the recycle bin"
                      >
                        Delete
                      </button>
                    )}
                    {!dir && (
                      <a
                        className="btn"
                        style={{ flex: "none", padding: "3px 9px", fontSize: 12 }}
                        href={withConn(`/api/files/download?path=${encodeURIComponent(e.path)}`)}
                        onClick={(ev) => ev.stopPropagation()}
                        download
                      >
                        Download
                      </a>
                    )}
                    <span className="fmeta mono" style={{ width: 58, textAlign: "right" }}>
                      {(e.mode & 0o777).toString(8).padStart(3, "0")}
                    </span>
                  </div>
                );
              })}

              {!rows.length && <Empty>{filter ? "Nothing here matches that." : "This folder is empty."}</Empty>}
            </div>
          )}
        </Card>

        {!!jobs.length && (
          <div className="upload-tray" role="status" aria-live="polite">
            <div className="upload-tray-head">
              <strong>
                {jobs.filter((j) => j.state === "done").length} of {jobs.length} uploaded
              </strong>
              {uploading && (
                <button className="link-btn" onClick={() => jobs.forEach(cancel)}>
                  Cancel all
                </button>
              )}
              <button
                className="link-btn"
                onClick={() => setJobs((j) => j.filter((x) => x.state === "sending" || x.state === "queued"))}
              >
                Clear finished
              </button>
            </div>
            {jobs.map((j) => (
              <div key={j.id} className={`upload-row ${j.state}`}>
                <span className="upload-name" title={`${j.dir}/${j.name}`}>
                  {j.name}
                </span>
                <span className="upload-size">
                  {bytes(j.sent)} / {bytes(j.total)}
                  {/* A size that changes is not the same as a speed. Without a
                    rate there is no way to tell a slow upload from a stuck one. */}
                  {j.state === "sending" && j.sent > 0 && <> · {rate(j.speed)}</>}
                </span>
                <div className="upload-bar">
                  <div style={{ width: `${j.total ? (j.sent / j.total) * 100 : 0}%` }} />
                </div>
                {j.state === "sending" || j.state === "queued" ? (
                  <button className="link-btn" onClick={() => cancel(j)}>
                    {j.state === "queued" ? "Waiting — cancel" : "Cancel"}
                  </button>
                ) : (
                  <span className="upload-state">{j.state === "done" ? "done" : (j.error ?? j.state)}</span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {preview && (
        <Preview entry={preview} siblings={viewable} onClose={() => setPreview(null)} onNavigate={setPreview} />
      )}

      {sharing && (
        <ShareFolder
          fixedPath={sharing}
          onClose={() => setSharing(null)}
          onDone={(jobId) => {
            if (jobId) setPermJobs((j) => [...j, { id: jobId, label: "Applying who can use it" }]);
          }}
        />
      )}

      {clash && (
        <Modal
          title={
            clash.names.length === 1 ? "That name is already here" : `${clash.names.length} names are already here`
          }
          subtitle={
            clash.names.slice(0, 3).join(", ") + (clash.names.length > 3 ? ` and ${clash.names.length - 3} more` : "")
          }
          onClose={() => setClash(null)}
          footer={
            <>
              <button className="btn" onClick={() => setClash(null)}>
                Cancel
              </button>
              <button className="btn" onClick={() => resolveClash("skip")}>
                Skip these
              </button>
              <button className="btn" onClick={() => resolveClash("both")}>
                Keep both
              </button>
              <button className="btn danger-solid" onClick={() => resolveClash("replace")}>
                Replace
              </button>
            </>
          }
        >
          <p className="modal-text">
            <strong>Keep both</strong> uploads them alongside what is here, numbered — {clash.names[0]} becomes{" "}
            <strong className="mono">{nextFreeName(clash.names[0], new Set(clash.names))}</strong>.{" "}
            <strong>Replace</strong> overwrites what is already there, which cannot be undone from here.
          </p>
        </Modal>
      )}

      {showBin && <RecycleBin path={path} onClose={() => setShowBin(false)} onChanged={() => void reload()} />}

      {deleting && (
        <DangerConfirm
          what={deleting.type === "DIRECTORY" ? "folder" : "file"}
          name={deleting.name}
          verb="Delete"
          onCancel={() => setDeleting(null)}
          onConfirm={async () => {
            const r = await post<OpAnswer & { binned: string[] }>("/api/files/recycle", {
              paths: [deleting.path],
            });
            const failed = await finished(r, () => undefined);
            if (failed.length) throw new Error(failed[0].error);
            await reload();
          }}
          extra={
            <p className="modal-text" style={{ marginTop: 10 }}>
              It moves to the recycle bin on this dataset, where it keeps taking up the same space until the bin is
              emptied. You can put it back from there.
            </p>
          }
        />
      )}

      {permsFor && (
        <PermissionsModal
          path={permsFor}
          onClose={() => setPermsFor(null)}
          onJob={(id, label) => setPermJobs((j) => [...j, { id, label }])}
        />
      )}

      {!!permJobs.length && (
        <div className="job-tray">
          {permJobs.map((j) => (
            <JobProgress
              key={j.id}
              jobId={j.id}
              label={j.label}
              onDone={() => setTimeout(() => setPermJobs((all) => all.filter((x) => x.id !== j.id)), 6000)}
            />
          ))}
        </div>
      )}

      {movingEntry && (
        <MoveEntry
          entry={movingEntry}
          onClose={() => setMovingEntry(null)}
          onMove={(to) => {
            const from = movingEntry.path;
            setMovingEntry(null);
            void moveItems([from], to);
          }}
        />
      )}

      {renaming && (
        <RenameEntry
          entry={renaming}
          onClose={() => setRenaming(null)}
          onDone={() => {
            setRenaming(null);
            void reload();
          }}
        />
      )}

      {creating && (
        <Modal
          title="New folder"
          subtitle={`Inside ${path}`}
          onClose={() => setCreating(false)}
          footer={
            <>
              <button className="btn" onClick={() => setCreating(false)}>
                Cancel
              </button>
              <button
                className="btn primary"
                disabled={!newName.trim() || busy}
                onClick={() => void submit(undefined as void)}
              >
                {busy ? "Creating…" : "Create"}
              </button>
            </>
          }
        >
          <Field label="Name" hint="No slashes — this creates one folder, here.">
            <Input
              value={newName}
              onChange={(e) => setNewName(e.target.value.replace(/\//g, ""))}
              onKeyDown={(e) => {
                if (e.key === "Enter" && newName.trim()) void submit(undefined as void);
              }}
              autoFocus
              placeholder="documents"
            />
          </Field>
          {mkErr && <ErrorBanner>{mkErr}</ErrorBanner>}
        </Modal>
      )}
    </>
  );
}

/**
 * The viewer.
 *
 * One component for every type because the surrounding behaviour — arrow keys,
 * next/previous, escape, download — should not change depending on what is
 * being looked at.
 */
function Preview({
  entry,
  siblings,
  onClose,
  onNavigate,
}: {
  entry: Entry;
  siblings: Entry[];
  onClose: () => void;
  onNavigate: (e: Entry) => void;
}) {
  const idx = siblings.findIndex((s) => s.path === entry.path);
  const prev = idx > 0 ? siblings[idx - 1] : null;
  const next = idx >= 0 && idx < siblings.length - 1 ? siblings[idx + 1] : null;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft" && prev) onNavigate(prev);
      if (e.key === "ArrowRight" && next) onNavigate(next);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [prev, next, onClose, onNavigate]);

  const src = withConn(`/api/files/content?path=${encodeURIComponent(entry.path)}`);
  const dl = withConn(`/api/files/download?path=${encodeURIComponent(entry.path)}`);

  return (
    <div className="viewer" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="viewer-bar">
        <div style={{ minWidth: 0 }}>
          <div className="viewer-name">{entry.name}</div>
          <div className="viewer-meta">
            {bytes(entry.size)}
            {idx >= 0 && siblings.length > 1 ? ` · ${idx + 1} of ${siblings.length}` : ""}
          </div>
        </div>
        <a className="btn" style={{ flex: "none" }} href={dl} download>
          Download
        </a>
        <button className="icon-btn" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>

      <div className="viewer-body" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
        {prev && (
          <button className="viewer-nav left" onClick={() => onNavigate(prev)} aria-label="Previous">
            ‹
          </button>
        )}
        {/* Keyed on the file, so the next one starts blank rather than
            showing the last one's text until its own arrives. */}
        <PreviewBody key={entry.path} entry={entry} src={src} />
        {next && (
          <button className="viewer-nav right" onClick={() => onNavigate(next)} aria-label="Next">
            ›
          </button>
        )}
      </div>
    </div>
  );
}

function PreviewBody({ entry, src }: { entry: Entry; src: string }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (entry.kind !== "text") return;
    let alive = true;
    fetch(src, { credentials: "same-origin" })
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `Could not read it (${r.status}).`);
        return r.text();
      })
      .then((t) => alive && setText(t))
      .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [entry.kind, src]);

  if (entry.kind === "image") {
    return (
      <img
        className="viewer-img"
        src={src}
        alt={entry.name}
        onError={() => setError("This image could not be decoded by the browser.")}
      />
    );
  }

  if (entry.kind === "video") {
    // key on the path so switching files reloads the element rather than
    // leaving the previous video playing underneath.
    return (
      <div className="viewer-media">
        <video key={entry.path} className="viewer-video" src={src} controls autoPlay playsInline />
        <p className="viewer-note">
          The file is copied to the console once so that seeking works, since the NAS's own download links cannot serve
          a byte range. Formats the browser cannot decode — MKV with certain codecs, for instance — will show controls
          but no picture; download those instead.
        </p>
      </div>
    );
  }

  if (entry.kind === "audio") {
    return (
      <div className="viewer-media">
        <audio key={entry.path} src={src} controls autoPlay style={{ width: "min(560px, 90vw)" }} />
      </div>
    );
  }

  if (entry.kind === "pdf") {
    // No sandbox, on purpose: the browser's own PDF viewer does not start in
    // a sandboxed frame, and this frame only ever holds a file the server
    // sends as application/pdf — never a page.
    // oxlint-disable-next-line react/iframe-missing-sandbox
    return <iframe className="viewer-doc" src={src} title={entry.name} />;
  }

  if (entry.kind === "text") {
    if (error)
      return (
        <div className="error-banner" style={{ maxWidth: 600 }}>
          {error}
        </div>
      );
    if (text === null) return <div className="viewer-note">Loading…</div>;
    return <pre className="viewer-text">{text}</pre>;
  }

  return <div className="viewer-note">There is no preview for this kind of file. Download it to open it.</div>;
}

function KindIcon({ kind }: { kind: Entry["kind"] }) {
  if (kind === "image")
    return (
      <svg
        className="file-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      >
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <circle cx="8.5" cy="9.5" r="1.6" />
        <path d="m4 17 5-5 4 4 3-2 4 4" />
      </svg>
    );
  if (kind === "video")
    return (
      <svg
        className="file-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      >
        <rect x="3" y="5" width="18" height="14" rx="2" />
        <path d="m10 9.5 5 2.5-5 2.5z" />
      </svg>
    );
  if (kind === "audio")
    return (
      <svg
        className="file-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      >
        <path d="M9 18V6l10-2v12" />
        <circle cx="7" cy="18" r="2" />
        <circle cx="17" cy="16" r="2" />
      </svg>
    );
  if (kind === "pdf")
    return (
      <svg
        className="file-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      >
        <path d="M14 3H7a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V7z" />
        <path d="M14 3v4h4" />
        <path d="M9 13h6M9 16.5h4" />
      </svg>
    );
  return <FileIcon />;
}

const FolderIcon = () => (
  <svg
    className="file-icon"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.7"
    strokeLinejoin="round"
  >
    <path d="M3 6h6l2 2h10v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" />
  </svg>
);
/** A bin, so the row reads as one at a glance rather than as a hidden folder. */
const BinIcon = () => (
  <svg
    className="file-icon"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.7"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M4 7h16" />
    <path d="M10 4h4a1 1 0 0 1 1 1v2H9V5a1 1 0 0 1 1-1z" />
    <path d="M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13" />
    <path d="M10 11v6M14 11v6" />
  </svg>
);
const FileIcon = () => (
  <svg
    className="file-icon"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.7"
    strokeLinejoin="round"
  >
    <path d="M14 3H7a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V7z" />
    <path d="M14 3v4h4" />
  </svg>
);
