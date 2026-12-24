import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { writeStateNow } from "./paths.js";

/**
 * The key that stored TrueNAS credentials are encrypted with.
 *
 * This used to fall back to a fixed string in the source when SESSION_SECRET
 * was unset. That is protection by obscurity, and it stops being protection at
 * all the moment the source is public: an API key for TrueNAS is equivalent to
 * root on the NAS, and a stored sudo password is exactly what it sounds like,
 * so a connections.json obtained from a backup or a misconfigured share could
 * be decrypted with a constant anyone can read in the repository.
 *
 * So there is no constant to fall back to any more. An operator who sets
 * SESSION_SECRET gets what they set; anyone else gets a random one, generated
 * once and kept, which is as good and requires nothing of them.
 */

/**
 * The old fallback, kept for one purpose: reading data written under it.
 *
 * Removing it outright would leave anyone who ever ran without SESSION_SECRET
 * with a file of credentials nothing can decrypt — their console would come
 * back up unable to reach their NAS, with no way to find out why. It is never
 * used to encrypt.
 */
export const LEGACY_DEV_SECRET = "truenas-ui-development-only";

export interface ResolvedSecret {
  secret: string;
  source: "keyfile" | "environment" | "file" | "generated";
  /** The file the secret was read from or written to, when there is one. */
  path?: string;
}

/** A 32-byte key, which is what aes-256-gcm takes. */
export function keyFrom(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

/**
 * The secret to use, in order of preference: what the operator set, what was
 * generated last time, or a new one.
 *
 * The generated one is written beside the data it protects with mode 0600. It
 * is deliberately a separate file rather than a line inside connections.json:
 * a key stored in the thing it encrypts protects nothing, and keeping them
 * apart means a copied data file is not also a copied key.
 */
export function resolveSecret(fromEnv: string | undefined, path: string, keyFile?: string): ResolvedSecret {
  /*
   * A key file somewhere else — a Docker secret, a tmpfs, a mount from
   * another dataset. It comes first because it is the only arrangement in
   * which a copy of the data folder is not also a copy of the key. A path
   * that was asked for and cannot be read is an error, never a reason to
   * quietly make a new key beside the data: that would orphan everything the
   * real one encrypted.
   */
  const wanted = keyFile?.trim();
  if (wanted) {
    let kept = "";
    try {
      kept = readFileSync(wanted, "utf8").trim();
    } catch (e) {
      throw new Error(
        `EZNAS_KEY_FILE points at ${wanted}, which cannot be read (${e instanceof Error ? e.message : String(e)}). ` +
          "The console will not start with a different key than the one its stored credentials were sealed with.",
        { cause: e },
      );
    }
    if (!kept) throw new Error(`EZNAS_KEY_FILE points at ${wanted}, which is empty.`);
    return { secret: kept, source: "keyfile", path: wanted };
  }

  const supplied = fromEnv?.trim();
  if (supplied) return { secret: supplied, source: "environment" };

  if (existsSync(path)) {
    const kept = readFileSync(path, "utf8").trim();
    if (kept) return { secret: kept, source: "file", path };
  }

  const made = randomBytes(32).toString("hex");
  // Beside-and-rename, like every other state file: a key file cut off halfway
  // is read back next start as a different, shorter key, and everything it
  // encrypted is then unreadable. Created 0600.
  writeStateNow(path, `${made}\n`);
  return { secret: made, source: "generated", path };
}

/**
 * Whether anyone but the owner can read the key file — which, for a file
 * whose whole job is to be the one thing a copied data folder lacks, is worth
 * saying out loud. Null when it is as it should be, or cannot be checked.
 */
export function keyFileWarning(path: string | undefined): string | null {
  if (!path || process.platform === "win32") return null;
  try {
    const mode = statSync(path).mode & 0o777;
    if (mode & 0o077) {
      return `The key file ${path} can be read by other accounts on this machine (mode ${mode.toString(8)}). It should be 600: chmod 600 "${path}".`;
    }
  } catch {
    /* gone or unreadable: the resolver has already said so */
  }
  return null;
}
