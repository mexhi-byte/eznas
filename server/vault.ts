import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/**
 * How a credential is sealed, and how the key that seals it can be locked away.
 *
 * Two things live here and nothing else: the envelope a stored secret is kept
 * in, and the wrapping of a data key under a passphrase. Neither knows what a
 * connection is. `store.ts` decides which key a given record is sealed with.
 *
 * ## The envelope
 *
 *     v2s.<context>.<salt>.<nonce>.<tag>.<ciphertext>      sealed with the console's secret
 *     v2k.<context>.<salt>.<nonce>.<tag>.<ciphertext>      sealed with the unlocked data key
 *
 * - AES-256-GCM with a fresh 96-bit nonce for every record.
 * - The key is not the secret itself but HKDF-SHA256 of it, with a random
 *   salt per record and the record's purpose as `info` — so the key that
 *   seals a server's API key is not the key that seals a mail password, and
 *   no two records share one.
 * - The context — "conn:<id>:apiKey" — is authenticated but not encrypted.
 *   A blob moved onto another server's record, or from the password field to
 *   the key field, opens under the right key and is refused anyway.
 *
 * The first format (`<nonce>.<tag>.<ciphertext>` under SHA-256 of the secret)
 * is still read, never written.
 */

/** The value `.env.example` used to ship. A secret everybody has is not one. */
export const PLACEHOLDER_SECRET = "generate-with-openssl-rand-hex-32";

/** Below this a secret is something a person typed, and can be guessed. */
export const MIN_SECRET_LENGTH = 16;

export type SealKind = "s" | "k";

const b64 = (b: Buffer): string => b.toString("base64url");
const unb64 = (s: string): Buffer => Buffer.from(s, "base64url");

/** "conn:abc:apiKey" → "conn". The subkey a record is sealed with depends on it. */
const purposeOf = (context: string): string => context.split(":")[0] || "general";

function subkey(material: string | Buffer, salt: Buffer, context: string): Buffer {
  const ikm = typeof material === "string" ? Buffer.from(material, "utf8") : material;
  return Buffer.from(hkdfSync("sha256", ikm, salt, `eznas/v2/${purposeOf(context)}`, 32));
}

export const isSealed = (blob: unknown): blob is string => typeof blob === "string" && /^v2[sk]\./.test(blob);

/** Which key a blob was sealed with, or null for the first format. */
export function kindOf(blob: string): SealKind | null {
  return blob.startsWith("v2s.") ? "s" : blob.startsWith("v2k.") ? "k" : null;
}

/** The context a sealed blob says it belongs to. Not trusted until it has been opened. */
export function contextOf(blob: string): string | null {
  if (!isSealed(blob)) return null;
  const part = blob.split(".")[1];
  return part === undefined ? null : unb64(part).toString("utf8");
}

export function seal(plain: string, material: string | Buffer, context: string, kind: SealKind = "s"): string {
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const head = `v2${kind}.${b64(Buffer.from(context, "utf8"))}`;
  const c = createCipheriv("aes-256-gcm", subkey(material, salt, context), nonce);
  c.setAAD(Buffer.from(head, "utf8"));
  const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return [head, b64(salt), b64(nonce), b64(c.getAuthTag()), b64(data)].join(".");
}

/**
 * Open a sealed blob. With `expect`, also insist it was sealed for that
 * context — which is what stops a blob being read from a record it was not
 * written to.
 */
export function open(blob: string, material: string | Buffer, expect?: string): string {
  const parts = blob.split(".");
  if (parts.length !== 6 || !isSealed(blob)) throw new Error("not a sealed value");
  const [kind, ctx, salt, nonce, tag, data] = parts;
  const context = unb64(ctx).toString("utf8");
  if (expect !== undefined && context !== expect) {
    throw new Error("this stored credential belongs to a different record");
  }
  const d = createDecipheriv("aes-256-gcm", subkey(material, unb64(salt), context), unb64(nonce));
  d.setAAD(Buffer.from(`${kind}.${ctx}`, "utf8"));
  d.setAuthTag(unb64(tag));
  return Buffer.concat([d.update(unb64(data)), d.final()]).toString("utf8");
}

/* ------------------------------------------------------- passphrase wrapping */

/**
 * A data key, wrapped under a passphrase nobody stores.
 *
 * scrypt at N=2^17 costs about a quarter of a second and 128 MB per guess on
 * a server CPU; the parameters are kept in the file so they can be raised
 * later without stranding anyone.
 */
export interface WrappedKey {
  v: 1;
  kdf: { name: "scrypt"; N: number; r: number; p: number; salt: string };
  nonce: string;
  tag: string;
  wrapped: string;
}

export const DEFAULT_COST = { N: 1 << 17, r: 8, p: 1 };

function stretch(passphrase: string, kdf: WrappedKey["kdf"]): Buffer {
  return scryptSync(passphrase.normalize("NFKC"), unb64(kdf.salt), 32, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: 256 * kdf.N * kdf.r,
  });
}

export function wrapKey(key: Buffer, passphrase: string, cost = DEFAULT_COST): WrappedKey {
  const kdf = { name: "scrypt" as const, ...cost, salt: b64(randomBytes(16)) };
  const kek = stretch(passphrase, kdf);
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", kek, nonce);
  c.setAAD(Buffer.from("eznas/lock/v1", "utf8"));
  const wrapped = Buffer.concat([c.update(key), c.final()]);
  kek.fill(0);
  return { v: 1, kdf, nonce: b64(nonce), tag: b64(c.getAuthTag()), wrapped: b64(wrapped) };
}

/** The data key, or a throw: a wrong passphrase and a damaged file look the same, on purpose. */
export function unwrapKey(file: WrappedKey, passphrase: string): Buffer {
  if (file?.v !== 1 || file.kdf?.name !== "scrypt")
    throw new Error("The lock file is not one this version understands.");
  // Parameters come from a file on disk; refuse ones chosen to exhaust memory.
  if (!(file.kdf.N >= 1024 && file.kdf.N <= 1 << 20 && file.kdf.r <= 16 && file.kdf.p <= 4)) {
    throw new Error("The lock file asks for key-stretching this console will not do.");
  }
  const kek = stretch(passphrase, file.kdf);
  try {
    const d = createDecipheriv("aes-256-gcm", kek, unb64(file.nonce));
    d.setAAD(Buffer.from("eznas/lock/v1", "utf8"));
    d.setAuthTag(unb64(file.tag));
    return Buffer.concat([d.update(unb64(file.wrapped)), d.final()]);
  } catch {
    throw new Error("That passphrase is not the one this console was locked with.");
  } finally {
    kek.fill(0);
  }
}

/* ------------------------------------------------------------------ hygiene */

/**
 * Take secrets out of text that is about to leave the server.
 *
 * A NAS that rejects a key sometimes quotes the call back, key included; a
 * URL in an error can carry one too. Anything headed for a response, a log
 * line or the audit log goes through here first.
 */
export function redact(text: string, secrets: ReadonlyArray<string | null | undefined>): string {
  let out = text;
  for (const s of secrets) {
    if (!s || s.length < 4) continue;
    out = out.split(s).join("[hidden]");
  }
  // A TrueNAS API key is "<id>-<64 characters>"; hide any that slipped past.
  return out.replace(/\b\d{1,6}-[A-Za-z0-9]{48,}\b/g, "[hidden]");
}

/** Why a secret must not be used, or null if it may be. */
export function weakSecret(secret: string): string | null {
  if (secret === PLACEHOLDER_SECRET) {
    return "SESSION_SECRET is still the placeholder from .env.example, which is public. Generate one with `openssl rand -hex 32`, or remove the line and the console will make its own.";
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    return `SESSION_SECRET is ${secret.length} characters; it protects every stored NAS credential and needs at least ${MIN_SECRET_LENGTH}. Generate one with \`openssl rand -hex 32\`, or remove the line and the console will make its own.`;
  }
  return null;
}

export const sameBytes = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);
