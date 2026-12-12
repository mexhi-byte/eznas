/**
 * Which recycle bin a path belongs to.
 *
 * The bin was meant to be per dataset and was built per pool: one `.recycle`
 * at /mnt/<pool>, whatever dataset the deleted thing lived on. Every dataset
 * is its own filesystem, so deleting from a child dataset was not a rename —
 * `mv` copied every byte into the pool's root dataset and then removed the
 * original, under the command runner's 30-second limit. A large folder ran out
 * of time half copied; a smaller one silently moved its space from one
 * dataset's quota to another's.
 *
 * So the bin is at the mountpoint of the dataset the item is on, and a delete
 * is a rename again.
 *
 * Pure, like restore-target.ts and for the same reason: every rule here is a
 * rule about strings, and a wrong one moves somebody's files to the wrong
 * place. The caller supplies the dataset mountpoints.
 */

const BIN = ".recycle";

const trimmed = (path: string): string => path.replace(/\/+$/, "") || "/";
const within = (path: string, dir: string): boolean => path.startsWith(`${dir}/`);

/** Mountpoints worth considering: real paths under /mnt, never inside a bin. */
function usable(mounts: readonly string[]): string[] {
  return mounts
    .filter((m) => typeof m === "string" && m.startsWith("/mnt/"))
    .map(trimmed)
    .filter((m) => !m.split("/").includes(BIN));
}

/**
 * The bin a path is inside, or is. Read off the path itself, so it is right
 * for a bin wherever it is — including one left at a pool root by an earlier
 * version, whose contents must stay listable and restorable.
 */
export function binHolding(path: string): string | null {
  const parts = trimmed(path).split("/");
  const at = parts.indexOf(BIN);
  // ["", "mnt", "<pool>", ".recycle"] is the shortest a bin can be.
  if (at < 3 || parts[1] !== "mnt") return null;
  return parts.slice(0, at + 1).join("/");
}

/**
 * The mountpoint of the dataset a path sits on.
 *
 * The longest mountpoint that is the path or contains it. If the list is
 * empty or does not cover the path — the NAS could not be asked, or answered
 * oddly — the pool root stands in, which is what the bin used before.
 */
export function datasetRootOf(path: string, mounts: readonly string[]): string | null {
  const p = trimmed(path);
  const parts = p.split("/");
  if (parts[1] !== "mnt" || !parts[2]) return null;
  let best = `/mnt/${parts[2]}`;
  for (const m of usable(mounts)) {
    if ((p === m || within(p, m)) && m.length > best.length) best = m;
  }
  return best;
}

/** The bin to show, or to empty, for the folder somebody is looking at. */
export function binForFolder(path: string, mounts: readonly string[]): string | null {
  const held = binHolding(path);
  if (held) return held;
  const root = datasetRootOf(path, mounts);
  return root ? `${root}/${BIN}` : null;
}

/**
 * Where an earlier version put what was deleted from this dataset: inside the
 * bins of the datasets above it, mirrored under their own roots. For
 * /mnt/tank/media/.recycle that is /mnt/tank/.recycle/media.
 *
 * Listed and emptied together with the dataset's own bin, so nothing deleted
 * before the change drops out of sight after it.
 */
export function olderBinFolders(bin: string, mounts: readonly string[]): string[] {
  const root = trimmed(bin).slice(0, -`/${BIN}`.length);
  const pool = `/mnt/${root.split("/")[2]}`;
  const above = new Set([pool, ...usable(mounts)]);
  return [...above]
    .filter((m) => within(root, m))
    .sort((a, b) => b.length - a.length)
    .map((m) => `${m}/${BIN}${root.slice(m.length)}`);
}

export interface DeleteTarget {
  bin: string;
  /** Where in the bin the item goes: its path under the dataset, mirrored. */
  to: string;
}

/**
 * Where a delete moves something, or why it will not.
 *
 * Throws with the sentence to show.
 */
export function deleteTarget(from: string, mounts: readonly string[]): DeleteTarget {
  const p = trimmed(from);
  if (binHolding(p)) throw new Error("That is already in the bin.");

  const parts = p.split("/").filter(Boolean);
  if (parts[0] !== "mnt" || parts.length < 3) throw new Error("A pool root cannot be deleted.");

  const all = usable(mounts);
  /*
   * A dataset is not a folder. Its mountpoint cannot be renamed away, and
   * what the person means — destroy the dataset and its snapshots — is a
   * different act with its own confirmation, on the Storage page.
   */
  if (all.includes(p)) {
    throw new Error("That is a dataset, not a folder. Delete a dataset from the Storage page.");
  }
  /*
   * Nor a folder with a dataset mounted somewhere inside it. The rename would
   * go through and carry the mounted dataset into the bin with it, still
   * mounted, at a path ZFS does not think it has.
   */
  const inside = all.find((m) => within(m, p));
  if (inside) {
    throw new Error(`That folder contains the dataset at ${inside}. Delete the dataset from the Storage page first.`);
  }

  const root = datasetRootOf(p, all)!;
  const bin = `${root}/${BIN}`;
  return { bin, to: `${bin}${p.slice(root.length)}` };
}
