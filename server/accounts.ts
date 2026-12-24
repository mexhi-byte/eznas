import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { firstRunNotice, generatedPassword } from "./accounts-bootstrap.js";
import { createHash } from "node:crypto";
import { encrypt, decrypt } from "./store.js";
import { dataFile, keepAside, writeState } from "./paths.js";
import { verifyStep } from "./totp.js";

/**
 * Who may sign in to this console.
 *
 * It used to be one shared password in the environment file, which meant one
 * password for the household and no way to let someone look at the dashboard
 * without also handing them the ability to destroy a pool. Accounts live here
 * instead, each with a role.
 *
 * Passwords are scrypt hashes with a per-account salt. Not HMAC, not a plain
 * digest: this file is the one thing an attacker who gets a copy of the data
 * directory would try to crack offline, and scrypt is what makes that expensive.
 */

export type Role = "admin" | "viewer";

export interface Account {
  id: string;
  username: string;
  /** scrypt$<salt-hex>$<hash-hex> — never leaves this module. */
  hash: string;
  role: Role;
  mfa: {
    enabled: boolean;
    secretEnc: string | null;
    recoveryHashes: string[];
    /** The thirty-second step of the last code accepted, so a code works once. */
    lastStep?: number;
  };
  createdAt: number;
  lastSeen: number | null;
  /**
   * Set on an account whose password the console chose, not a person.
   *
   * Enforced on the server rather than by showing a dialog: a generated
   * password that is never changed is a password sitting in a log file, and a
   * prompt the browser can skip is not a requirement.
   */
  mustChangePassword?: boolean;
  /**
   * Counts the times every session for this account has been ended at once.
   *
   * A session cookie is signed, not stored, so there is nothing to delete when
   * a password changes. The cookie carries the number it was issued under and
   * is refused once the account has moved past it — which is what makes
   * "change the password" also mean "sign out whoever else knew the old one".
   */
  sessionEpoch?: number;
  /** Folders a viewer is confined to. Empty or absent means no restriction. */
  folders?: string[];
}

export interface PublicAccount {
  id: string;
  username: string;
  role: Role;
  mfa: boolean;
  recoveryRemaining: number;
  createdAt: number;
  lastSeen: number | null;
  folders: string[];
}

const FILE = dataFile("ACCOUNTS_FILE", "accounts.json");
const SCRYPT_KEYLEN = 64;

let accounts: Account[] = [];

/* ---------------------------------------------------------------- hashing */

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN);
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = scryptSync(password, Buffer.from(saltHex, "hex"), expected.length);
  return timingSafeEqual(actual, expected);
}

/* -------------------------------------------------------------- persistence */

function save(): void {
  writeState(FILE, JSON.stringify(accounts, null, 2));
}

/**
 * Load the accounts, creating the first one if there are none.
 *
 * The seed matters more than it looks: an install that upgrades into this build
 * has a working UI_PASSWORD and no accounts file, and coming up with an empty
 * account list would lock the owner out of their own console. The existing
 * password becomes the first admin, and the old single global second factor
 * moves onto that account rather than being silently dropped.
 */
export function init(legacyMfa?: Account["mfa"]): void {
  if (existsSync(FILE)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(FILE, "utf8"));
      // `null` and `{}` parse without complaint and are not accounts. The
      // first crashed the start on `.length`; the second was taken for "no
      // accounts yet" and a new admin was saved over the file.
      if (!Array.isArray(parsed)) throw new Error("not a list of accounts");
      accounts = (parsed as Account[]).filter((a) => a && typeof a.id === "string" && typeof a.hash === "string");
      if (parsed.length && !accounts.length) throw new Error("no usable account in it");
      for (const a of accounts) a.mfa ??= { enabled: false, secretEnc: null, recoveryHashes: [] };
    } catch (e) {
      /*
       * Kept, not overwritten. Starting empty means a first admin is created
       * below and saved over this file — and a file that was one stray byte
       * away from readable, holding every account and second factor, would be
       * gone for good.
       */
      const aside = keepAside(FILE);
      console.error(`[accounts] unreadable, starting empty.${aside ? ` The old file was kept as ${aside}:` : ""}`, e);
      accounts = [];
    }
  }
  if (accounts.length) return;

  const username = process.env.UI_USERNAME ?? "admin";
  const seed = process.env.UI_PASSWORD;
  /*
   * No UI_PASSWORD is no longer a dead end.
   *
   * It used to log "nobody can sign in" and leave a console that had started
   * successfully and could not be used, with the fix buried in an env file the
   * owner had not been told about. There is still no default password — a
   * fixed one would be published with this source, and the console holds an
   * API key equivalent to root on the NAS — so one is generated and shown
   * once, and the account is marked as needing it changed.
   */
  const password = seed ?? generatedPassword();
  accounts = [
    {
      id: randomUUID(),
      username,
      hash: hashPassword(password),
      role: "admin",
      mfa: legacyMfa?.enabled ? legacyMfa : { enabled: false, secretEnc: null, recoveryHashes: [] },
      createdAt: Date.now(),
      lastSeen: null,
      mustChangePassword: !seed,
    },
  ];
  save();
  if (seed) {
    console.log(`[accounts] created the first admin "${username}" from UI_PASSWORD`);
  } else {
    console.log(firstRunNotice(username, password));
  }
}

/* ------------------------------------------------------------------ lookup */

export const all = (): Account[] => accounts;
export const byId = (id: string): Account | undefined => accounts.find((a) => a.id === id);

/** Usernames are matched case-insensitively; nobody remembers the capitals. */
export const byName = (username: string): Account | undefined =>
  accounts.find((a) => a.username.toLowerCase() === username.trim().toLowerCase());

export const publicView = (a: Account): PublicAccount => ({
  id: a.id,
  username: a.username,
  role: a.role,
  mfa: a.mfa.enabled,
  recoveryRemaining: a.mfa.recoveryHashes.length,
  createdAt: a.createdAt,
  lastSeen: a.lastSeen,
  folders: a.folders ?? [],
});

export const epochOf = (a: Account): number => a.sessionEpoch ?? 0;

/** The account a session still stands for, or undefined once it has been ended. */
export function forSession(session: { accountId: string; epoch: number } | null): Account | undefined {
  if (!session) return undefined;
  const account = byId(session.accountId);
  return account && epochOf(account) === session.epoch ? account : undefined;
}

/** End every session this account has, everywhere. */
export function endSessions(id: string): void {
  const account = byId(id);
  if (!account) return;
  account.sessionEpoch = epochOf(account) + 1;
  save();
}

/**
 * Check a username and password.
 *
 * A wrong username and a wrong password have to cost the same: returning early
 * on an unknown name makes the response measurably faster, which is how an
 * attacker enumerates who exists. The dummy hash keeps both paths doing the
 * same scrypt work.
 */
const DUMMY = hashPassword(randomBytes(16).toString("hex"));

export function authenticate(username: string, password: string): Account | null {
  const account = byName(username);
  const ok = verifyPassword(password, account?.hash ?? DUMMY);
  return ok && account ? account : null;
}

/* ------------------------------------------------------------------ writing */

export function create(input: { username: string; password: string; role: Role; folders?: string[] }): Account {
  const username = input.username.trim();
  if (!/^[a-zA-Z0-9._-]{2,32}$/.test(username)) {
    throw new Error("A username can use letters, numbers, dot, dash and underscore, 2 to 32 characters.");
  }
  if (byName(username)) throw new Error(`Somebody is already called "${username}".`);
  requireStrong(input.password);

  const account: Account = {
    id: randomUUID(),
    username,
    hash: hashPassword(input.password),
    role: input.role,
    mfa: { enabled: false, secretEnc: null, recoveryHashes: [] },
    createdAt: Date.now(),
    lastSeen: null,
    ...(input.folders?.length ? { folders: input.folders } : {}),
  };
  accounts.push(account);
  save();
  return account;
}

export function update(
  id: string,
  patch: { username?: string; password?: string; role?: Role; folders?: string[] },
): Account {
  const account = byId(id);
  if (!account) throw new Error("No such account.");

  if (patch.username && patch.username.trim() !== account.username) {
    const username = patch.username.trim();
    if (!/^[a-zA-Z0-9._-]{2,32}$/.test(username)) {
      throw new Error("A username can use letters, numbers, dot, dash and underscore, 2 to 32 characters.");
    }
    if (byName(username)) throw new Error(`Somebody is already called "${username}".`);
    account.username = username;
  }
  if (patch.password) {
    requireStrong(patch.password);
    account.hash = hashPassword(patch.password);
    // Whoever knew the old password is signed out with it.
    account.sessionEpoch = epochOf(account) + 1;
    // Whoever set this chose it, so the console has nothing left to insist on.
    delete account.mustChangePassword;
  }
  if (patch.role && patch.role !== account.role) {
    // Demoting the last admin would leave a console nobody can administer, and
    // no way back in short of editing JSON on the box.
    if (account.role === "admin" && admins().length === 1) {
      throw new Error("This is the only administrator. Make somebody else an administrator first.");
    }
    account.role = patch.role;
    // A role is read on every request, but a demotion should not leave an
    // open root shell behind it.
    account.sessionEpoch = epochOf(account) + 1;
  }
  if (patch.folders !== undefined) account.folders = patch.folders;
  save();
  return account;
}

export function remove(id: string): void {
  const account = byId(id);
  if (!account) return;
  if (account.role === "admin" && admins().length === 1) {
    throw new Error("This is the only administrator, so it cannot be deleted.");
  }
  accounts = accounts.filter((a) => a.id !== id);
  save();
}

export function touch(id: string): void {
  const account = byId(id);
  if (!account) return;
  account.lastSeen = Date.now();
  save();
}

const admins = (): Account[] => accounts.filter((a) => a.role === "admin");

function requireStrong(password: string): void {
  if (password.length < 8) throw new Error("A password needs at least 8 characters.");
}

/* --------------------------------------------------------------------- 2FA */

/**
 * The second-factor secret, or null when there is none — or none that can be
 * read. A secret encrypted under a key this console no longer has must not
 * throw: the throw happened before recovery codes were looked at, so the one
 * situation they exist for was the one they could not be used in.
 */
export const mfaSecret = (a: Account): string | null => {
  if (!a.mfa.secretEnc) return null;
  try {
    return decrypt(a.mfa.secretEnc);
  } catch {
    return null;
  }
};

/**
 * Check an authenticator code for an account, and use it up.
 *
 * A code already accepted — or one from an earlier step than the last one
 * accepted — is refused, so a code seen in transit cannot be sent again.
 */
export function checkTotp(id: string, code: string, now = Date.now()): boolean {
  const account = byId(id);
  if (!account) return false;
  const secret = mfaSecret(account);
  if (!secret) return false;
  const step = verifyStep(secret, code, 1, now);
  if (step === null) return false;
  if (account.mfa.lastStep !== undefined && step <= account.mfa.lastStep) return false;
  account.mfa.lastStep = step;
  save();
  return true;
}

/** A current code or an unused recovery code. Either proves the second factor. */
export function checkSecondFactor(id: string, code: string): boolean {
  return checkTotp(id, code) || consumeRecovery(id, code);
}

export function setMfa(id: string, secret: string | null, recovery: string[]): void {
  const account = byId(id);
  if (!account) throw new Error("No such account.");
  account.mfa = {
    enabled: !!secret,
    secretEnc: secret ? encrypt(secret) : null,
    recoveryHashes: recovery.map((code) => hashRecovery(code)),
  };
  save();
}

const normalise = (code: string): string => code.replace(/[^A-Z0-9]/gi, "").toUpperCase();

/** How recovery codes were stored before they were salted. Still recognised, never written. */
const legacyRecoveryHash = (code: string): string => createHash("sha256").update(normalise(code)).digest("hex");

/** `r2$<salt>$<sha256(salt:code)>` — salted, so one table does not crack every account's codes. */
function hashRecovery(code: string, salt = randomBytes(12).toString("hex")): string {
  const digest = createHash("sha256")
    .update(`${salt}:${normalise(code)}`)
    .digest("hex");
  return `r2$${salt}$${digest}`;
}

function recoveryMatches(stored: string, code: string): boolean {
  const expected = stored.startsWith("r2$") ? hashRecovery(code, stored.split("$")[1] ?? "") : legacyRecoveryHash(code);
  return expected.length === stored.length && timingSafeEqual(Buffer.from(expected), Buffer.from(stored));
}

/** Spend a recovery code. Used once, it stops working — that is the point. */
export function consumeRecovery(id: string, code: string): boolean {
  const account = byId(id);
  if (!account || normalise(code).length < 10) return false;
  // Every stored code is compared, not just up to the first match, so the
  // time taken says nothing about which one it was.
  let idx = -1;
  account.mfa.recoveryHashes.forEach((stored, i) => {
    if (recoveryMatches(stored, code) && idx === -1) idx = i;
  });
  if (idx === -1) return false;
  account.mfa.recoveryHashes.splice(idx, 1);
  save();
  return true;
}
