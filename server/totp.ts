import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * TOTP, RFC 6238.
 *
 * Implemented here rather than pulled in: it is forty lines, and an
 * authentication primitive is a poor place to inherit a supply chain.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function generateSecret(bytes = 20): string {
  return base32Encode(randomBytes(bytes));
}

function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function codeAt(secret: string, counter: number): string {
  const key = base32Decode(secret);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", key).update(buf).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

/**
 * Check a code, allowing one step either side.
 *
 * The window exists because phone clocks drift and because a code typed at
 * :29 is often submitted at :31. One step each way is the usual compromise
 * between that and handing an attacker extra guesses.
 */
export function verify(secret: string, code: string, window = 1): boolean {
  return verifyStep(secret, code, window) !== null;
}

/**
 * The same check, answering *which* thirty-second step the code belongs to.
 *
 * A code is good for its step and one either side — ninety seconds — and
 * within that time it was good as often as it was sent: read over a shoulder
 * or off a proxy log, it signed in a second time. The caller remembers the
 * step of the last code it accepted and refuses that step or any earlier one,
 * which makes each code single-use.
 */
export function verifyStep(secret: string, code: string, window = 1, now = Date.now()): number | null {
  const cleaned = code.replace(/\D/g, "");
  if (cleaned.length !== 6) return null;
  const counter = Math.floor(now / 30_000);
  let found: number | null = null;
  for (let drift = -window; drift <= window; drift++) {
    const expected = codeAt(secret, counter + drift);
    // Constant-time even though both are six known-length digits: the habit is
    // cheaper to keep than to remember where it mattered.
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(cleaned)) && found === null) found = counter + drift;
  }
  return found;
}

/** The code for a moment in time. For tests, and for nothing else. */
export const codeFor = (secret: string, now = Date.now()): string => codeAt(secret, Math.floor(now / 30_000));

/** The otpauth:// URI an authenticator app scans. */
export function provisioningUri(secret: string, label: string, issuer: string): string {
  const l = encodeURIComponent(label);
  const i = encodeURIComponent(issuer);
  return `otpauth://totp/${i}:${l}?secret=${secret}&issuer=${i}&algorithm=SHA1&digits=6&period=30`;
}

/**
 * Single-use codes for when the phone is lost, stored hashed by the caller.
 *
 * Eighty bits each. They were forty, hashed with a bare SHA-256 — which, for
 * anyone holding a copy of the accounts file, is a search of a trillion
 * values and an afternoon's work.
 */
export function recoveryCodes(count = 8): string[] {
  return Array.from({ length: count }, () =>
    randomBytes(10)
      .toString("hex")
      .toUpperCase()
      .match(/.{1,5}/g)!
      .join("-"),
  );
}
