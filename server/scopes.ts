import { posix } from "node:path";
import { HttpError, underMnt } from "./http.js";
import type { Account } from "./accounts.js";

/**
 * Which folders an account may open in the file browser.
 *
 * The console reaches the NAS with one API key, so the NAS cannot tell one
 * console account from another: without this, a viewer account made for a
 * family member could open every file on every pool. A scope is a list of
 * folders; an account that has one sees those folders, what is inside them,
 * and just enough of the path above them to walk there.
 *
 * Three rules keep it honest:
 *
 *  - It is enforced here, on the server, on the path that will actually be
 *    opened — after normalising, and again on the path a symlink resolves to.
 *  - An administrator is never scoped. An administrator has a root shell one
 *    click away, and a restriction that can be stepped around is worse than
 *    none because somebody will rely on it.
 *  - It governs the contents of files and folders. Pool names, share names
 *    and the like are still on the pages that show them.
 */

const MAX_FOLDERS = 32;

/** Tidy a list of folders as it arrives from the browser. Throws on anything that is not one. */
export function normaliseFolders(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new Error('"folders" must be a list of folders.');
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f-\u009f]/.test(raw)) throw new Error("A folder contains a character that cannot be used.");
    const path = underMnt(raw.trim()).replace(/\/+$/, "");
    if (path === "/mnt") {
      throw new Error("/mnt is everything. To give an account every folder, leave its folders empty.");
    }
    if (!out.includes(path)) out.push(path);
  }
  if (out.length > MAX_FOLDERS) throw new Error(`An account can be given at most ${MAX_FOLDERS} folders.`);
  // A folder inside another one on the list adds nothing; dropping it keeps
  // what is shown to the administrator equal to what is enforced.
  return out.filter((p) => !out.some((other) => other !== p && p.startsWith(`${other}/`)));
}

/** The folders this account is confined to. Empty means it is not confined. */
export function scopeOf(account: Pick<Account, "role" | "folders">): string[] {
  return account.role === "admin" ? [] : (account.folders ?? []);
}

const clean = (path: string): string => posix.normalize(path).replace(/(?<=.)\/+$/, "");

/** Whether `path` is one of the folders, or inside one. */
export function inScope(folders: readonly string[], path: string): boolean {
  if (!folders.length) return true;
  const p = clean(path);
  return folders.some((f) => p === f || p.startsWith(`${f}/`));
}

/** Whether `path` is on the way down to one of the folders — shown, but only as a way through. */
export function leadsToScope(folders: readonly string[], path: string): boolean {
  const p = clean(path);
  return folders.some((f) => f.startsWith(`${p}/`));
}

/** Refuse a path this account may not open. The message does not say whether it exists. */
export function requireInScope(folders: readonly string[], path: string): void {
  if (!inScope(folders, path)) throw new HttpError("This account does not have access to that folder.", 403);
}

/**
 * What a listing of `dir` may show.
 *
 * Inside a scope: everything. On the way to one: only the entries that lead
 * further towards it, so walking from /mnt to /mnt/tank/family/ana shows one
 * name at each step and nothing beside it. Anywhere else: refused.
 */
export function visibleEntries<T extends { path?: unknown }>(
  folders: readonly string[],
  dir: string,
  entries: T[],
): T[] {
  if (inScope(folders, dir)) return entries;
  if (!leadsToScope(folders, dir)) {
    throw new HttpError("This account does not have access to that folder.", 403);
  }
  return entries.filter((e) => {
    const p = String(e.path ?? "");
    return inScope(folders, p) || leadsToScope(folders, p);
  });
}

/** Where a search rooted at `root` may actually look. */
export function searchRoots(folders: readonly string[], root: string): string[] {
  if (inScope(folders, root)) return [root];
  const r = clean(root);
  const inside = folders.filter((f) => f.startsWith(`${r}/`));
  if (!inside.length) throw new HttpError("This account does not have access to that folder.", 403);
  return inside;
}

/* ------------------------------------------------- what no viewer may open */

/**
 * The console's own state, and the apps' secrets.
 *
 * A folder scope is opt-in, and an account without one sees every folder —
 * which, on an install made by `install.sh`, includes /mnt/<pool>/eznas: the
 * env file holding the session-signing secret, the accounts file, the stored
 * API keys and the key they are encrypted with. A viewer who could download
 * those could sign an administrator's session and open a root shell. Refusing
 * the backup route to viewers meant nothing while the same files were one
 * click away in Files.
 *
 * So these are refused to every account that is not an administrator, scoped
 * or not, on the path asked for and again on the path it resolves to:
 *
 *  - anything under /mnt/.ix-apps, where TrueNAS keeps every app's
 *    configuration, passwords included;
 *  - the console's install folder, when it is known (EZNAS_HOST_DIR, which
 *    the installer sets — the console cannot see its NAS-side path from
 *    inside a container);
 *  - the state files by name, wherever they are, because it often is not
 *    known. Refusing a viewer every file called accounts.json costs little;
 *    serving the one that matters costs the NAS.
 *
 * An administrator is not restricted: an administrator can download the same
 * things as a backup, and has a shell.
 */
const STATE_FILE =
  /^(eznas\.env|(accounts|connections|settings|events)\.json|connections\.json\.key|audit\.jsonl)([.~-].*)?$/i;

/** Files whose presence marks a folder as the console's own data folder. */
const DATA_MARKERS = new Set(["connections.json.key", "accounts.json", "connections.json", "eznas.env"]);

const hostDir = (): string | null => {
  const raw = (process.env.EZNAS_HOST_DIR ?? "").trim();
  if (!raw.startsWith("/")) return null;
  const dir = clean(raw);
  // "/" or "/mnt" would refuse everything, which is a misconfiguration and
  // not a wish.
  return dir === "/" || dir === "/mnt" ? null : dir;
};

/** Whether this path is one a viewer is never served, whatever their folders. */
export function isOffLimits(path: string): boolean {
  const p = clean(path);
  const parts = p.split("/").filter(Boolean);
  if (parts[0] === "mnt" && parts.includes(".ix-apps")) return true;
  const host = hostDir();
  if (host && (p === host || p.startsWith(`${host}/`))) return true;
  return STATE_FILE.test(parts[parts.length - 1] ?? "");
}

/** Whether a listing is of the console's own data folder, going by what is in it. */
export function looksLikeConsoleData(names: Iterable<unknown>): boolean {
  for (const n of names) if (DATA_MARKERS.has(String(n))) return true;
  return false;
}

const DENIED = "This account does not have access to that.";

/** Refuse a viewer a path that is off limits. Administrators pass. */
export function requireAllowed(account: Pick<Account, "role">, ...paths: string[]): void {
  if (account.role === "admin") return;
  for (const p of paths) if (isOffLimits(p)) throw new HttpError(DENIED, 403);
}

/** Refuse a viewer a folder whose contents say it is the console's own. */
export function requireNotConsoleData(account: Pick<Account, "role">, names: Iterable<unknown>): void {
  if (account.role === "admin") return;
  if (looksLikeConsoleData(names)) throw new HttpError(DENIED, 403);
}

/** A path with any trailing slash gone, so two spellings of a folder compare equal. */
export const tidyPath = (path: string): string => clean(path);
