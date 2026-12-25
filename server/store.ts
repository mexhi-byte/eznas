import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { TrueNas } from "./truenas.js";
import { HttpError } from "./http.js";
import { LEGACY_DEV_SECRET, keyFileWarning, keyFrom, resolveSecret } from "./secret.js";
import { dataFile, freezeState, keepAside, writeState, writeStateNow } from "./paths.js";
import * as vault from "./vault.js";

/**
 * Where TrueNAS servers are configured.
 *
 * Connections used to live in the environment file, which meant adding a second
 * NAS was a redeploy. They are stored here instead so the console can manage
 * more than one box, and so an operator can add one without shell access.
 *
 * API keys are encrypted at rest. A key for this API is equivalent to root on
 * the NAS, so a readable file of them would be worth more than the dashboard.
 * How they are sealed is in `vault.ts`; which key seals them is decided here:
 * the console's own secret, or — with the lock turned on — a data key that
 * exists only in memory and only after somebody has typed the passphrase.
 */

/** What the NAS said about the key this console holds. Never the key itself. */
export interface KeyInfo {
  /** The NAS account the key signs in as. */
  user: string | null;
  /** It is root's key: every call this console makes is made as root. */
  root: boolean;
  /** The account has the full-administrator role. */
  fullAdmin: boolean;
  keyId: number | null;
  keyName: string | null;
  /** When the NAS will stop accepting it, as a timestamp; null for never. */
  expiresAt: number | null;
  checkedAt: number;
}

export interface Connection {
  id: string;
  name: string;
  url: string;
  fingerprint: string | null;
  /** Never leaves the server; the wire format uses `hasKey` instead. */
  apiKeyEnc: string;
  /**
   * The NAS account's own password, for sudo.
   *
   * Separate from the API key and optional, because it buys exactly one thing:
   * the file operations TrueNAS has no API for. The JSON-RPC interface offers
   * mkdir but no move, rename or delete, so those have to go through a shell,
   * and the shell runs as an account that cannot write into a pool root
   * without sudo. Stored the same way as the API key and, like it, never sent
   * back to the browser.
   */
  sudoEnc?: string;
  isDefault: boolean;
  /**
   * Somebody ticked "I know this link is not verified": a plain ws:// address,
   * or wss:// with no certificate pinned. Without it such a server cannot be
   * added — the API key would cross a link nothing has authenticated.
   */
  allowInsecure?: boolean;
  keyInfo?: KeyInfo;
}

export type PublicConnection = Omit<Connection, "apiKeyEnc" | "sudoEnc"> & {
  hasKey: boolean;
  hasSudo: boolean;
  connected: boolean;
  error: string | null;
  /** "plain": no TLS at all. "unpinned": TLS to a certificate nothing checks. */
  insecure: "plain" | "unpinned" | null;
};

const FILE = dataFile("DATA_FILE", "connections.json");
const KEY_FILE = `${FILE}.key`;
const LOCK_FILE = `${FILE}.lock`;

/**
 * Resolved once, because generating one twice would write two different keys
 * and orphan whatever the first encrypted.
 */
let resolved: ReturnType<typeof resolveSecret> | null = null;
let keyWarning: string | null = null;

/** Keys that were in force before an interrupted re-key; read with, never written with. */
let olderSecrets: string[] = [];

function secret() {
  if (!resolved) {
    resolved = resolveSecret(process.env.SESSION_SECRET, KEY_FILE, process.env.EZNAS_KEY_FILE);
    if (resolved.source === "generated") {
      console.log(
        `[store] no SESSION_SECRET set — generated one and kept it at ${KEY_FILE}. ` +
          "Back it up with the data file: without it the stored API keys cannot be read.",
      );
    }
    if (resolved.source === "environment" || resolved.source === "keyfile") {
      const weak = vault.weakSecret(resolved.secret);
      if (weak) {
        /*
         * Refused outright on a console with nothing stored yet. On one that
         * already holds credentials sealed with this secret, refusing would
         * make them unreachable — the console comes up dead and the owner
         * cannot even read the servers out to move them — so it starts, and
         * says so on every page that lists servers until the secret changes.
         */
        if (!existsSync(FILE)) {
          resolved = null;
          throw new Error(weak);
        }
        keyWarning = `${weak} Stored credentials are still readable; use "New encryption key" in Settings after fixing it.`;
        console.error(`[store] ${weak}`);
      }
    }
    const perms = keyFileWarning(resolved.path);
    if (perms) {
      keyWarning = keyWarning ? `${keyWarning} ${perms}` : perms;
      console.error(`[store] ${perms}`);
    }
    finishInterruptedRekey();
  }
  return resolved;
}

/**
 * The secret sessions are signed with — the same one the encryption key is
 * derived from, so an install without SESSION_SECRET keeps its sessions across
 * a restart instead of signing everyone out each time the container comes up.
 */
export const sessionSecret = (): string => secret().secret;

/** Where the secret in force came from. */
export const secretSource = (): "keyfile" | "environment" | "file" | "generated" => secret().source;

/** Something about the key an administrator should fix, or null. */
export const keyProblem = (): string | null => {
  secret();
  return keyWarning;
};

/* ------------------------------------------------------------------ the lock */

/** Thrown for anything that needs a NAS credential while the console is locked. */
export class LockedError extends HttpError {
  readonly locked = true;
  constructor() {
    super("This console is locked. An administrator has to enter the passphrase before it can reach a NAS.", 423);
    this.name = "LockedError";
  }
}

let lockFile: vault.WrappedKey | null | undefined;
/** The data key. In memory only, and only between an unlock and the next restart. */
let dataKey: Buffer | null = null;

function readLock(): vault.WrappedKey | null {
  if (lockFile !== undefined) return lockFile;
  lockFile = null;
  if (existsSync(LOCK_FILE)) {
    try {
      lockFile = JSON.parse(readFileSync(LOCK_FILE, "utf8")) as vault.WrappedKey;
    } catch (e) {
      // Unreadable is not "off": treating it as off would write the next
      // credential under the ordinary secret and report the lock as disabled.
      console.error("[store] the lock file is unreadable; the console stays locked:", e);
      lockFile = { v: 1, kdf: { name: "scrypt", N: 0, r: 0, p: 0, salt: "" }, nonce: "", tag: "", wrapped: "" };
    }
  }
  return lockFile;
}

export const lockEnabled = (): boolean => readLock() !== null;
export const locked = (): boolean => lockEnabled() && dataKey === null;

export function lockState(): {
  enabled: boolean;
  locked: boolean;
  wanted: boolean;
  keySource: string;
  keyWarning: string | null;
} {
  return {
    enabled: lockEnabled(),
    locked: locked(),
    // The operator asked for it in the environment and nobody has set a passphrase yet.
    wanted: process.env.EZNAS_UNLOCK === "passphrase" && !lockEnabled(),
    keySource: secretSource(),
    keyWarning: keyProblem(),
  };
}

const MIN_PASSPHRASE = 10;
function checkPassphrase(p: string): void {
  if (typeof p !== "string" || p.length < MIN_PASSPHRASE) {
    throw new Error(
      `A passphrase needs at least ${MIN_PASSPHRASE} characters. A sentence is easier to remember than a password.`,
    );
  }
}

function dropClients(): void {
  for (const [id, c] of clients) {
    c.close();
    for (const fn of replacedListeners) fn(id);
  }
  clients.clear();
}

/** Turn the lock on: seal every stored credential under a new data key only the passphrase opens. */
export function enableLock(passphrase: string, cost = vault.DEFAULT_COST): void {
  if (lockEnabled()) throw new Error("The lock is already on.");
  checkPassphrase(passphrase);
  // Everything must be readable now, or it would be sealed away unread.
  const opened = connections.map((c) => ({
    c,
    apiKey: c.apiKeyEnc ? openCred(c.apiKeyEnc, c.id, "apiKey") : null,
    sudo: c.sudoEnc ? openCred(c.sudoEnc, c.id, "sudo") : null,
  }));
  const key = randomBytes(32);
  const wrapped = vault.wrapKey(key, passphrase, cost);
  // The wrapped key reaches the disk before anything is sealed with it: a
  // crash after this line leaves credentials still under the old key, which
  // is still read.
  writeStateNow(LOCK_FILE, JSON.stringify(wrapped, null, 2));
  lockFile = wrapped;
  dataKey = key;
  for (const { c, apiKey, sudo } of opened) {
    if (apiKey !== null) c.apiKeyEnc = sealCred(apiKey, c.id, "apiKey");
    if (sudo !== null) c.sudoEnc = sealCred(sudo, c.id, "sudo");
  }
  save();
}

/** Turn it off again. Needs the console unlocked: the credentials have to be read to be re-sealed. */
export function disableLock(): void {
  if (!lockEnabled()) throw new Error("The lock is not on.");
  if (locked()) throw new LockedError();
  const opened = connections.map((c) => ({
    c,
    apiKey: c.apiKeyEnc ? openCred(c.apiKeyEnc, c.id, "apiKey") : null,
    sudo: c.sudoEnc ? openCred(c.sudoEnc, c.id, "sudo") : null,
  }));
  lockFile = null;
  for (const { c, apiKey, sudo } of opened) {
    if (apiKey !== null) c.apiKeyEnc = sealCred(apiKey, c.id, "apiKey");
    if (sudo !== null) c.sudoEnc = sealCred(sudo, c.id, "sudo");
  }
  save();
  rmSync(LOCK_FILE, { force: true });
  dataKey?.fill(0);
  dataKey = null;
}

/** Enter the passphrase after a restart. Throws on a wrong one. */
export function unlock(passphrase: string): void {
  const file = readLock();
  if (!file) throw new Error("The lock is not on.");
  dataKey = vault.unwrapKey(file, passphrase);
  try {
    migrateSecrets();
  } catch (e) {
    console.error("[store] could not re-seal stored credentials after unlocking:", e);
  }
}

export function changePassphrase(current: string, next: string, cost = vault.DEFAULT_COST): void {
  const file = readLock();
  if (!file) throw new Error("The lock is not on.");
  checkPassphrase(next);
  const key = vault.unwrapKey(file, current);
  const wrapped = vault.wrapKey(key, next, cost);
  writeStateNow(LOCK_FILE, JSON.stringify(wrapped, null, 2));
  lockFile = wrapped;
  if (dataKey && dataKey !== key) key.fill(0);
  else dataKey = key;
}

/** Forget the data key, as a restart would. */
export function lockNow(): void {
  if (!lockEnabled()) throw new Error("The lock is not on.");
  dataKey?.fill(0);
  dataKey = null;
  dropClients();
}

/* ------------------------------------------------------------ seal and open */

/**
 * Whether `blob` can be read with a given secret — for checking a backup
 * before it replaces credentials that work with ones that may not.
 *
 * A blob sealed with a data key cannot be checked without the passphrase; it
 * is taken on trust, because the lock file that opens it travels in the same
 * backup.
 */
export function decryptsUnder(blob: string, withSecret: string): boolean {
  const kind = vault.kindOf(blob);
  if (kind === "k") return true;
  if (kind === "s") {
    try {
      vault.open(blob, withSecret);
      return true;
    } catch {
      return false;
    }
  }
  for (const key of [keyFrom(withSecret), keyFrom(LEGACY_DEV_SECRET)]) {
    try {
      decryptWith(blob, key);
      return true;
    } catch {
      /* try the next */
    }
  }
  return false;
}

/** True if `blob` had to be read with the old built-in key. */
let readWithLegacyKey = false;

/** The first format: nonce.tag.data under SHA-256 of the secret. Read, never written. */
function decryptWith(blob: string, key: Buffer): string {
  const [iv, tag, data] = blob.split(".");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(data, "base64")), d.final()]).toString("utf8");
}

/** Only for tests and for reading what an old version wrote: the first format. */
export function encryptV1ForTests(plain: string, withSecret = secret().secret): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyFrom(withSecret), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return [iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(".");
}

/**
 * Seal something that is not a NAS credential — a mail password, a second
 * factor's secret — under the console's own secret. `context` says what it
 * is; a blob opened with a different context than it was sealed with is
 * refused.
 */
export function encrypt(plain: string, context = "general"): string {
  return vault.seal(plain, secret().secret, context, "s");
}

function openFirstFormat(blob: string): string {
  for (const s of [secret().secret, ...olderSecrets]) {
    try {
      return decryptWith(blob, keyFrom(s));
    } catch {
      /* try the next */
    }
  }
  /*
   * Written before there was a real key.
   *
   * Anyone who ran a version that fell back to the built-in constant has a
   * file encrypted with it. Refusing to read that would bring their console
   * back up unable to reach their NAS and unable to say why, so it is read
   * once with the old key and re-encrypted with the real one on the next
   * save. The constant is never used to encrypt.
   */
  const viaLegacy = decryptWith(blob, keyFrom(LEGACY_DEV_SECRET));
  readWithLegacyKey = true;
  return viaLegacy;
}

let readWithOlderSecret = false;

export function decrypt(blob: string, context?: string): string {
  const kind = vault.kindOf(blob);
  if (kind === "k") {
    if (!dataKey) throw new LockedError();
    return vault.open(blob, dataKey, context);
  }
  if (kind === "s") {
    try {
      return vault.open(blob, secret().secret, context);
    } catch (e) {
      for (const s of olderSecrets) {
        try {
          const plain = vault.open(blob, s, context);
          readWithOlderSecret = true;
          return plain;
        } catch {
          /* try the next */
        }
      }
      throw e;
    }
  }
  return openFirstFormat(blob);
}

const ctxFor = (id: string, field: "apiKey" | "sudo"): string => `conn:${id}:${field}`;

/** Seal a NAS credential for one connection's one field. */
function sealCred(plain: string, id: string, field: "apiKey" | "sudo"): string {
  if (lockEnabled()) {
    if (!dataKey) throw new LockedError();
    return vault.seal(plain, dataKey, ctxFor(id, field), "k");
  }
  return vault.seal(plain, secret().secret, ctxFor(id, field), "s");
}

/** Open it again — and refuse a blob that was sealed for another server or another field. */
function openCred(blob: string, id: string, field: "apiKey" | "sudo"): string {
  return decrypt(blob, vault.isSealed(blob) ? ctxFor(id, field) : undefined);
}

/**
 * Something encrypted under another installation's secret, encrypted again
 * under this one's. For a restore onto a console whose secret differs.
 */
export function reencryptFrom(blob: string, fromSecret: string): string {
  const kind = vault.kindOf(blob);
  // Under a data key: the secret has nothing to do with it, and the lock file
  // that opens it is restored alongside.
  if (kind === "k") return blob;
  if (kind === "s") {
    return vault.seal(vault.open(blob, fromSecret), secret().secret, vault.contextOf(blob) ?? "general", "s");
  }
  let plain: string;
  try {
    plain = decryptWith(blob, keyFrom(fromSecret));
  } catch {
    plain = decryptWith(blob, keyFrom(LEGACY_DEV_SECRET));
  }
  return encrypt(plain);
}

let connections: Connection[] = [];

function load(): void {
  if (!existsSync(FILE)) {
    connections = [];
    return;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(FILE, "utf8"));
    if (!Array.isArray(parsed)) throw new Error("not a list of servers");
    connections = parsed as Connection[];
  } catch (e) {
    // Kept, not left to be written over by the next save: this file holds
    // every server and its key, and "starting empty" used to be the last
    // anyone saw of them.
    const aside = keepAside(FILE);
    console.error(
      `[store] connections file is unreadable, starting empty.${aside ? ` The old file was kept as ${aside}.` : ""}`,
      e,
    );
    connections = [];
    return;
  }
  try {
    migrateSecrets();
  } catch (e) {
    // A credential that decrypts under neither key is not a reason to refuse
    // to start: the rest of the console still works, and the connection will
    // report its own failure when something tries to use it.
    console.error("[store] could not re-encrypt stored credentials:", e);
  }
}

function save(): void {
  writeState(FILE, JSON.stringify(connections, null, 2));
}

/**
 * Re-seal anything not in the current envelope under the key now in force.
 *
 * Three kinds of record end up here: ones written in the first format; ones
 * still readable only with the old built-in key, which is public; and ones
 * sealed with the ordinary secret on a console whose lock has since been
 * turned on (or the reverse). Reading each of them works, so nothing is
 * broken — this is what stops them staying that way for ever.
 *
 * A record that cannot be read at all is left exactly as it is: the
 * connection reports its own failure when something uses it.
 */
function migrateSecrets(): void {
  if (!connections.length) return;
  const want: vault.SealKind = lockEnabled() ? "k" : "s";
  if (want === "k" && !dataKey) return; // nothing can be sealed until someone unlocks
  readWithLegacyKey = false;
  let rewritten = 0;
  let legacy = 0;
  for (const c of connections) {
    for (const [field, prop] of [
      ["apiKey", "apiKeyEnc"],
      ["sudo", "sudoEnc"],
    ] as const) {
      const blob = c[prop];
      if (!blob) continue;
      readWithOlderSecret = false;
      const before = readWithLegacyKey;
      let plain: string;
      try {
        plain = openCred(blob, c.id, field);
      } catch (e) {
        console.error(
          `[store] the stored ${field} for "${c.name}" cannot be read:`,
          e instanceof Error ? e.message : e,
        );
        continue;
      }
      if (vault.kindOf(blob) === want && !readWithOlderSecret) continue;
      if (readWithLegacyKey && !before) legacy += 1;
      c[prop] = sealCred(plain, c.id, field);
      rewritten += 1;
    }
  }
  if (!rewritten) return;
  save();
  console.log(
    `[store] re-encrypted ${rewritten} stored credential(s) in the current format with this installation's own key.` +
      (legacy || readWithLegacyKey ? " Some were written with the built-in development key, which is public." : ""),
  );
}

/**
 * Adopt the environment-configured server on first run.
 *
 * Without this, upgrading an install that was configured through the .env file
 * would come up with no servers at all and look like data loss.
 */
export function init(): void {
  // Outside load()'s forgiving try/catch: a secret that must not be used is a
  // reason not to start, not a line in the log.
  secret();
  load();
  const envUrl = process.env.TRUENAS_URL;
  const envKey = process.env.TRUENAS_API_KEY;
  if (connections.length === 0 && envUrl && envKey && !locked()) {
    const id = randomUUID();
    connections.push({
      id,
      name: process.env.TRUENAS_NAME ?? "TrueNAS",
      url: envUrl,
      fingerprint: process.env.TRUENAS_FINGERPRINT || null,
      apiKeyEnc: sealCred(envKey, id, "apiKey"),
      isDefault: true,
      // The operator wrote this address into the environment themselves.
      ...(transportProblem(envUrl, process.env.TRUENAS_FINGERPRINT || null, false) ? { allowInsecure: true } : {}),
    });
    save();
    console.log("[store] adopted the server from the environment");
  }
}

export const all = (): Connection[] => connections;

export function get(id: string | null | undefined): Connection | undefined {
  if (!id) return connections.find((c) => c.isDefault) ?? connections[0];
  return connections.find((c) => c.id === id);
}

/* ---------------------------------------------------------------- transport */

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[?::1\]?)$/i;

/** What kind of unverified link an address is, if it is one. */
export function insecureKind(url: string, fingerprint: string | null | undefined): "plain" | "unpinned" | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  // The same machine is not a network: nothing sits on the path to listen or answer.
  if (LOOPBACK.test(u.hostname)) return null;
  if (u.protocol === "ws:" || u.protocol === "http:") return "plain";
  return fingerprint ? null : "unpinned";
}

/**
 * Why a key must not be sent to this address as things stand, or null.
 *
 * An API key is root on the NAS. Over ws:// it crosses the network readable
 * by anything on the path — and TrueNAS itself revokes a key it sees used over
 * plain HTTP. Over wss:// without a pin, the certificate is self-signed and
 * nothing checks it, so whoever answers gets the key. Both are possible, but
 * only when a person has said so for this server; the same machine
 * (localhost) is not a network and is exempt.
 */
export function transportProblem(
  url: string,
  fingerprint: string | null | undefined,
  allowInsecure: boolean | undefined,
): string | null {
  if (allowInsecure) return null;
  const kind = insecureKind(url, fingerprint);
  if (kind === "plain") {
    return (
      "That address is plain ws://, so the API key would cross the network unencrypted — and TrueNAS revokes a key it sees used that way. " +
      "Use wss:// (https) instead, or tick “Allow an unencrypted connection” if you accept that for this server."
    );
  }
  if (kind === "unpinned") {
    return (
      "No certificate is pinned for this server, so nothing would check who receives the API key. " +
      "Use “Check the certificate” and pin what it shows, or tick “Connect without checking the certificate” if you accept that for this server."
    );
  }
  return null;
}

/* ------------------------------------------------------------- add / change */

export function add(input: {
  name: string;
  url: string;
  apiKey: string;
  fingerprint?: string | null;
  sudoPassword?: string;
  allowInsecure?: boolean;
}): Connection {
  const id = randomUUID();
  const conn: Connection = {
    id,
    name: input.name,
    url: input.url,
    fingerprint: input.fingerprint || null,
    apiKeyEnc: sealCred(input.apiKey, id, "apiKey"),
    ...(input.sudoPassword ? { sudoEnc: sealCred(input.sudoPassword, id, "sudo") } : {}),
    isDefault: connections.length === 0,
    ...(input.allowInsecure ? { allowInsecure: true } : {}),
  };
  connections.push(conn);
  save();
  return conn;
}

export function update(
  id: string,
  patch: {
    name?: string;
    url?: string;
    apiKey?: string;
    fingerprint?: string | null;
    isDefault?: boolean;
    sudoPassword?: string | null;
    allowInsecure?: boolean;
  },
): Connection {
  const conn = connections.find((c) => c.id === id);
  if (!conn) throw new Error("No such connection.");
  // Sealed first, so a locked console refuses before anything is half-changed.
  const apiKeyEnc = patch.apiKey ? sealCred(patch.apiKey, id, "apiKey") : null;
  const sudoEnc = patch.sudoPassword ? sealCred(patch.sudoPassword, id, "sudo") : null;
  if (patch.name !== undefined) conn.name = patch.name;
  if (patch.url !== undefined) conn.url = patch.url;
  if (patch.fingerprint !== undefined) conn.fingerprint = patch.fingerprint || null;
  if (patch.allowInsecure !== undefined) {
    if (patch.allowInsecure) conn.allowInsecure = true;
    else delete conn.allowInsecure;
  }
  // An empty key means "leave it alone", so that editing a name does not force
  // the operator to paste the key again.
  if (apiKeyEnc) {
    conn.apiKeyEnc = apiKeyEnc;
    // What the NAS said about the old key says nothing about this one.
    delete conn.keyInfo;
  }
  // null clears it, "" (or absent) leaves it alone — same rule as the key, plus
  // a way to take the password back out again.
  if (patch.sudoPassword === null) delete conn.sudoEnc;
  else if (sudoEnc) conn.sudoEnc = sudoEnc;
  if (patch.isDefault) for (const c of connections) c.isDefault = c.id === id;
  save();
  replaceClient(id);
  return conn;
}

function replaceClient(id: string): void {
  clients.get(id)?.close();
  clients.delete(id);
  for (const fn of replacedListeners) fn(id);
}

export function remove(id: string): void {
  const wasDefault = connections.find((c) => c.id === id)?.isDefault;
  connections = connections.filter((c) => c.id !== id);
  if (wasDefault && connections.length) connections[0].isDefault = true;
  save();
  replaceClient(id);
}

/* ------------------------------------------------------------------ clients */

const clients = new Map<string, TrueNas>();

/**
 * Told when a connection's client has been thrown away — edited or removed.
 *
 * Anything holding the old client is now holding a closed socket: the live
 * statistics stream kept its subscription to it and showed a frozen page
 * until somebody reloaded.
 */
const replacedListeners = new Set<(id: string) => void>();
export function onClientReplaced(fn: (id: string) => void): () => void {
  replacedListeners.add(fn);
  return () => replacedListeners.delete(fn);
}

/**
 * The live client for a connection, created on first use and then reused.
 *
 * The decrypted key is handed to the client and kept nowhere else: this
 * module holds only the sealed form, and the client is closed and dropped
 * when the connection is edited, removed or the console is locked.
 */
export function clientFor(conn: Connection): TrueNas {
  const existing = clients.get(conn.id);
  if (existing) return existing;
  const client = new TrueNas(conn.url, openCred(conn.apiKeyEnc, conn.id, "apiKey"), conn.fingerprint ?? undefined);
  clients.set(conn.id, client);
  return client;
}

export function publicView(conn: Connection): PublicConnection {
  const client = clients.get(conn.id);
  const { apiKeyEnc, sudoEnc, ...rest } = conn;
  return {
    ...rest,
    hasKey: !!apiKeyEnc,
    hasSudo: !!sudoEnc,
    connected: client?.connected ?? false,
    error: client?.lastError ? vault.redact(client.lastError, []) : null,
    insecure: insecureKind(conn.url, conn.fingerprint),
  };
}

/**
 * Try a set of credentials without saving them.
 *
 * Saving first and finding out later is how an operator ends up with a broken
 * entry they then have to guess the fault in; this reports the NAS's own reason
 * before anything is written.
 */
export async function test(input: {
  url: string;
  apiKey: string;
  fingerprint?: string | null;
  allowInsecure?: boolean;
}): Promise<{ ok: boolean; error?: string; version?: string; hostname?: string; keyInfo?: KeyInfo }> {
  // Before a socket is opened: a test is the first time a key is sent anywhere.
  const problem = transportProblem(input.url, input.fingerprint, input.allowInsecure);
  if (problem) return { ok: false, error: problem };
  const probe = new TrueNas(input.url, input.apiKey, input.fingerprint || undefined);
  try {
    const info = await probe.call<{ version: string; hostname: string }>("system.info");
    const keyInfo = await inspectKey(probe, input.apiKey).catch(() => undefined);
    return { ok: true, version: info.version, hostname: info.hostname, ...(keyInfo ? { keyInfo } : {}) };
  } catch (e) {
    return { ok: false, error: vault.redact(e instanceof Error ? e.message : String(e), [input.apiKey]) };
  } finally {
    probe.close();
  }
}

/** The stored sudo password, or null when this connection has none. */
export const sudoPasswordFor = (conn: Connection): string | null =>
  conn.sudoEnc ? openCred(conn.sudoEnc, conn.id, "sudo") : null;

export function closeAll(): void {
  for (const c of clients.values()) c.close();
  clients.clear();
}

/* ------------------------------------------------------- what the key can do */

/** As much of a NAS client as this needs; lets a stand-in be used in tests. */
export interface NasLike {
  call<T = unknown>(method: string, params?: unknown[]): Promise<T>;
  close?(): void;
}

/** A TrueNAS API key is "<id>-<secret>"; the id is not secret and finds its record. */
export function keyIdOf(apiKey: string): number | null {
  const m = /^(\d+)-/.exec(apiKey);
  return m ? Number(m[1]) : null;
}

function whenOf(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") return raw < 1e12 ? raw * 1000 : raw;
  if (typeof raw === "object" && raw !== null && "$date" in raw) return whenOf((raw as { $date: unknown }).$date);
  const t = Date.parse(String(raw));
  return Number.isFinite(t) ? t : null;
}

/**
 * Ask the NAS whose key this is and when it runs out.
 *
 * Shown so that "this console acts as root" is something the owner has seen
 * rather than something true they never chose, and so an expiring key is a
 * notice two weeks ahead instead of an outage.
 */
export async function inspectKey(nas: NasLike, apiKey: string, now = Date.now()): Promise<KeyInfo> {
  const me = await nas.call<Record<string, unknown>>("auth.me").catch(() => ({}) as Record<string, unknown>);
  const user = typeof me.pw_name === "string" ? me.pw_name : null;
  const privilege = (me.privilege ?? {}) as { roles?: unknown };
  const roles = Array.isArray(privilege.roles) ? privilege.roles.map(String) : [];
  const attributes = Array.isArray(me.account_attributes) ? me.account_attributes.map(String) : [];
  const keyId = keyIdOf(apiKey);
  let keyName: string | null = null;
  let expiresAt: number | null = null;
  if (keyId !== null) {
    const rows = await nas
      .call<Array<Record<string, unknown>>>("api_key.query", [[["id", "=", keyId]]])
      .catch(() => [] as Array<Record<string, unknown>>);
    const row = Array.isArray(rows) ? rows[0] : undefined;
    if (row) {
      keyName = typeof row.name === "string" ? row.name : null;
      expiresAt = whenOf(row.expires_at);
    }
  }
  return {
    user,
    root: user === "root" || me.pw_uid === 0,
    fullAdmin: roles.includes("FULL_ADMIN") || attributes.includes("FULL_ADMIN") || attributes.includes("SYS_ADMIN"),
    keyId,
    keyName,
    expiresAt,
    checkedAt: now,
  };
}

/** Ask again and remember the answer. Best effort: a NAS that is down changes nothing. */
export async function refreshKeyInfo(id: string, nas?: NasLike): Promise<KeyInfo | null> {
  const conn = connections.find((c) => c.id === id);
  if (!conn) return null;
  const info = await inspectKey(nas ?? clientFor(conn), openCred(conn.apiKeyEnc, conn.id, "apiKey"));
  // The connection may have been removed while the NAS was answering.
  const still = connections.find((c) => c.id === id);
  if (!still) return null;
  still.keyInfo = info;
  save();
  return info;
}

const DAY = 86_400_000;

/**
 * Notices for keys about to run out, for the monitor to raise.
 *
 * `key` is stable per server so one expiry is one notice, not one a minute.
 */
export function keyExpiryNotices(
  list: readonly Connection[] = connections,
  now = Date.now(),
  withinDays = 14,
): Array<{
  key: string;
  connId: string;
  level: "warning" | "critical";
  title: string;
  detail: string;
  daysLeft: number;
}> {
  const out = [];
  for (const c of list) {
    const at = c.keyInfo?.expiresAt;
    if (!at) continue;
    const daysLeft = Math.floor((at - now) / DAY);
    if (daysLeft > withinDays) continue;
    const gone = at <= now;
    out.push({
      key: `nas:keyexpiry:${c.id}`,
      connId: c.id,
      level: gone || daysLeft <= 3 ? ("critical" as const) : ("warning" as const),
      title: gone
        ? `The API key for ${c.name} has expired`
        : `The API key for ${c.name} expires in ${Math.max(daysLeft, 0)} day(s)`,
      detail: gone
        ? "This console can no longer reach that NAS. Create a new key in TrueNAS and paste it under Settings → Servers."
        : "Use “Replace the key” under Settings → Servers, or create a new one in TrueNAS, before it runs out.",
      daysLeft,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ rotation */

export interface RotateIo {
  /** The connection as it is now, signed in with the key being replaced. */
  current: NasLike;
  /** A fresh, separate sign-in with a given key — to prove the new one works. */
  connect(apiKey: string): NasLike;
  now?: () => number;
}

/**
 * Replace the key this console holds with a new one, and remove the old.
 *
 * Ordered so that at every point there is a key that works and that this
 * console still has:
 *
 *   1. create a new key on the NAS, for the same account;
 *   2. sign in with it on a separate connection — a key that was created but
 *      does not work must never be the one that gets saved;
 *   3. save it;
 *   4. only then delete the old key.
 *
 * A failure at 1 or 2 leaves the old key in use and removes the new one. A
 * failure at 3 does the same. A failure at 4 leaves the new key in use and
 * says the old one is still on the NAS to be deleted by hand.
 */
export async function rotateKey(
  id: string,
  io?: RotateIo,
): Promise<{ ok: true; keyInfo: KeyInfo; oldKeyRemoved: boolean; warning?: string }> {
  const conn = connections.find((c) => c.id === id);
  if (!conn) throw new Error("No such connection.");
  const oldKey = openCred(conn.apiKeyEnc, conn.id, "apiKey");
  const oldId = keyIdOf(oldKey);
  const live: RotateIo = io ?? {
    current: clientFor(conn),
    connect: (apiKey) => new TrueNas(conn.url, apiKey, conn.fingerprint ?? undefined),
  };
  const now = live.now?.() ?? Date.now();
  const hide = (e: unknown, extra: string[] = []): string =>
    vault.redact(e instanceof Error ? e.message : String(e), [oldKey, ...extra]);

  const me = await live.current.call<Record<string, unknown>>("auth.me").catch((e: unknown) => {
    throw new Error(`The NAS did not say which account this key belongs to, so nothing was changed: ${hide(e)}`);
  });
  const username = typeof me.pw_name === "string" ? me.pw_name : null;
  if (!username) throw new Error("The NAS did not say which account this key belongs to, so nothing was changed.");

  let created: Record<string, unknown>;
  try {
    created = await live.current.call<Record<string, unknown>>("api_key.create", [
      { name: `eznas-${new Date(now).toISOString().slice(0, 10)}-${randomBytes(2).toString("hex")}`, username },
    ]);
  } catch (e) {
    throw new Error(`The NAS would not create a new key, so the current one is still in use: ${hide(e)}`, { cause: e });
  }
  const newKey = typeof created?.key === "string" ? created.key : "";
  const newId = typeof created?.id === "number" ? created.id : keyIdOf(newKey);
  const discard = async (): Promise<void> => {
    if (newId !== null) await live.current.call("api_key.delete", [newId]).catch(() => undefined);
  };
  if (!newKey) {
    await discard();
    throw new Error("The NAS created a key but did not hand it over, so the current one is still in use.");
  }

  const probe = live.connect(newKey);
  try {
    await probe.call("system.info");
  } catch (e) {
    await discard();
    throw new Error(
      `The new key did not work, so it was removed and the current one is still in use: ${hide(e, [newKey])}`,
      {
        cause: e,
      },
    );
  } finally {
    probe.close?.();
  }

  const previous = { apiKeyEnc: conn.apiKeyEnc, keyInfo: conn.keyInfo };
  try {
    conn.apiKeyEnc = sealCred(newKey, conn.id, "apiKey");
    delete conn.keyInfo;
    writeStateNow(FILE, JSON.stringify(connections, null, 2));
  } catch (e) {
    conn.apiKeyEnc = previous.apiKeyEnc;
    if (previous.keyInfo) conn.keyInfo = previous.keyInfo;
    await discard();
    throw new Error(
      `The new key could not be saved, so it was removed and the current one is still in use: ${hide(e, [newKey])}`,
      {
        cause: e,
      },
    );
  }

  // From here the new key is the one in use. The old client goes; the next
  // call opens one with the new key.
  if (!io) replaceClient(id);
  const after = io ? live.connect(newKey) : clientFor(conn);
  let oldKeyRemoved = false;
  let warning: string | undefined;
  try {
    if (oldId === null) throw new Error("the old key's number could not be read from it");
    await after.call("api_key.delete", [oldId]);
    oldKeyRemoved = true;
  } catch (e) {
    warning = `The new key is in use, but the old one could not be removed from the NAS (${hide(e, [newKey])}). Delete it there under Credentials → API Keys.`;
  }
  const keyInfo = await inspectKey(after, newKey, now).catch((): KeyInfo => ({
    user: username,
    root: username === "root",
    fullAdmin: false,
    keyId: newId,
    keyName: null,
    expiresAt: null,
    checkedAt: now,
  }));
  if (io) after.close?.();
  conn.keyInfo = keyInfo;
  save();
  return { ok: true, keyInfo, oldKeyRemoved, ...(warning ? { warning } : {}) };
}

/* -------------------------------------------------------------------- re-key */

/** Every string under a key ending in "Enc", with what holds it. */
function sealedFields(node: unknown, out: Array<{ holder: Record<string, unknown>; field: string }> = []) {
  if (Array.isArray(node)) for (const n of node) sealedFields(n, out);
  else if (node && typeof node === "object") {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (typeof v === "string" && v && /Enc$/.test(k)) out.push({ holder: node as Record<string, unknown>, field: k });
      else sealedFields(v, out);
    }
  }
  return out;
}

/**
 * A new master secret, and everything sealed with the old one sealed again.
 *
 * `files` are the JSON state files that hold sealed values (connections,
 * accounts, settings). Nothing is written until every value has been read
 * with the old secret and sealed with the new one in memory. Then, in order:
 * the new key goes to `<key>.next`, the old to `<key>.bak`, the data files are
 * replaced, and `.next` is renamed over the key. A stop at any point leaves a
 * console that starts: `finishInterruptedRekey` completes the rename and keeps
 * reading with the `.bak` key whatever had not been rewritten yet.
 *
 * State writes are frozen afterwards — the other modules still hold what they
 * loaded, sealed with the old secret — so the caller must restart the process.
 */
export function rekey(files: readonly string[]): { files: number; values: number } {
  const src = secret();
  if (src.source === "environment") {
    throw new Error(
      "The encryption key comes from SESSION_SECRET in the environment, so this console cannot replace it. " +
        "Remove that setting (the console then keeps its own key file) or change it where it is set.",
    );
  }
  const keyPath = src.path ?? KEY_FILE;
  const next = randomBytes(32).toString("hex");
  const planned: Array<[string, string]> = [];
  let values = 0;
  for (const file of new Set(files)) {
    if (!existsSync(file)) continue;
    const doc: unknown = JSON.parse(readFileSync(file, "utf8"));
    for (const { holder, field } of sealedFields(doc)) {
      const blob = String(holder[field]);
      if (vault.kindOf(blob) === "k") continue; // under the data key; the secret is not involved
      const plain = decrypt(blob);
      holder[field] = vault.seal(plain, next, vault.contextOf(blob) ?? "general", "s");
      values += 1;
    }
    planned.push([file, JSON.stringify(doc, null, 2)]);
  }
  writeStateNow(`${keyPath}.next`, `${next}\n`);
  copyFileSync(keyPath, `${keyPath}.bak`);
  for (const [file, text] of planned) writeStateNow(file, text);
  renameSync(`${keyPath}.next`, keyPath);
  rmSync(`${keyPath}.bak`, { force: true });
  freezeState();
  return { files: planned.length, values };
}

/**
 * Pick up a re-key that was cut off.
 *
 * `.next` on disk means the data files may already be under the new key, so
 * it becomes the key; `.bak` on disk means some may still be under the old
 * one, so it stays readable until an administrator re-keys again.
 */
function finishInterruptedRekey(): void {
  if (!resolved?.path) return;
  const path = resolved.path;
  try {
    if (existsSync(`${path}.next`)) {
      const next = readFileSync(`${path}.next`, "utf8").trim();
      if (next) {
        if (!existsSync(`${path}.bak`)) copyFileSync(path, `${path}.bak`);
        renameSync(`${path}.next`, path);
        resolved = { ...resolved, secret: next };
        console.error("[store] finished a change of encryption key that was interrupted.");
      }
    }
    if (existsSync(`${path}.bak`)) {
      const old = readFileSync(`${path}.bak`, "utf8").trim();
      if (old && old !== resolved.secret) {
        olderSecrets = [old];
        console.error(
          `[store] ${path}.bak holds the previous encryption key and is still being read with. ` +
            'Use "New encryption key" in Settings once more to finish, then it is removed.',
        );
      }
    }
  } catch (e) {
    console.error("[store] could not check for an interrupted change of encryption key:", e);
  }
}
