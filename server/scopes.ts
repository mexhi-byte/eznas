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
