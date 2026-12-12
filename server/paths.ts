import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Where the console keeps its own state.
 *
 * Five modules each hard-coded a default under /opt/truenas-ui/data — the
 * project's first name — and each read its own environment variable to move
 * it. Renaming the default without care would have made an existing source
 * install come up with no servers, no accounts and no settings, which looks
 * exactly like data loss. So the old directory is still honoured: it is used
 * whenever it exists and the new one does not.
 *
 * DATA_DIR moves everything at once. The per-file variables still work and
 * win over it, because the Dockerfile and any hand-written unit file set them.
 */
const DEFAULT_DIR = "/opt/eznas/data";
const LEGACY_DIR = "/opt/truenas-ui/data";

let chosen: string | null = null;

export function dataDir(): string {
  if (chosen) return chosen;
  const env = process.env.DATA_DIR?.trim();
  if (env) chosen = env;
  else if (!existsSync(DEFAULT_DIR) && existsSync(LEGACY_DIR)) chosen = LEGACY_DIR;
  else chosen = DEFAULT_DIR;
  return chosen;
}

/** The path for one state file: its own variable if set, else a name under the data directory. */
export function dataFile(envName: string, filename: string): string {
  const own = process.env[envName]?.trim();
  return own || join(dataDir(), filename);
}

/**
 * Write a state file so that it is either the old contents or the new, never
 * half of one.
 *
 * writeFileSync truncates and then writes. A crash, a full disk or a pulled
 * plug between the two leaves an empty or cut-off file, and the next start
 * reads that as "no accounts" or "no servers" — which looks exactly like data
 * loss, and for accounts used to end with a fresh admin being generated over
 * the top. Writing beside the file and renaming over it is atomic on every
 * filesystem this runs on.
 */
export function writeState(file: string, contents: string | Buffer): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, contents, { mode: 0o600 });
  renameSync(tmp, file);
}
