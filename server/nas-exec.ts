import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import * as store from "./store.js";
import { verifyPinOnUpgrade } from "./pinned.js";

/**
 * Running a command on the NAS.
 *
 * This exists because TrueNAS 25.04's JSON-RPC API cannot move, rename or
 * delete a file. It has filesystem.mkdir, get, put, stat, listdir, chown and
 * setperm — and nothing else. Every other way of reorganising a folder goes
 * through a shell, so that is what this does, over the same /websocket/shell
 * endpoint the terminal page uses.
 *
 * What makes it safe enough to build on:
 *
 *  - Arguments are single-quoted with embedded quotes escaped, and callers
 *    confine every path to /mnt before it gets here. Nothing is interpolated
 *    raw.
 *  - The finished command is never typed. It is base64-encoded and decoded on
 *    the NAS, so no byte a person chose reaches the terminal's line editor.
 *    See runScript.
 *  - Terminal echo is turned off before sudo runs and HISTFILE is unset, so
 *    the password is neither shown nor remembered — and it is only sent when
 *    sudo has actually asked for it. An account that needs no password (root,
 *    or NOPASSWD) is never sent one: there would be nothing to read it, and
 *    the shell would run the password as a command line.
 */

/** Single-quote a string for the shell, escaping any quote inside it. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/**
 * Reject anything that could break out of the quoting or confuse the protocol.
 *
 * Quoting protects an argument from the shell's parser. It does nothing about
 * the terminal the command is typed into: these commands go down a
 * pseudo-terminal to an interactive shell, and its line editor acts on control
 * characters before the parser ever sees a quote. Ctrl-U inside a quoted
 * argument erases everything typed so far, and whatever follows it becomes a
 * command line of its own — so a search for `a^Urm -rf … #` ran the `rm`. A
 * newline or carriage return ends the line early in the same way.
 *
 * So every control character is refused, C0 and C1 alike, along with DEL. None
 * is legal in a name this console will ever have listed, so refusing them
 * costs nothing.
 */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export function safeArg(value: string, what = "That"): string {
  if (CONTROL.test(value)) throw new Error(`${what} contains a character that cannot be used.`);
  return value;
}

export const safePath = (path: string): string => safeArg(path, "That path");

/**
 * The last line of defence, on the finished command line.
 *
 * Every caller is expected to have checked its own arguments. This is here
 * for the caller that one day forgets: a command line carrying a control
 * character is never typed into a shell, whoever built it.
 */
function typed(command: string): string {
  if (CONTROL.test(command)) throw new Error("That command contains a character that cannot be sent to the NAS.");
  return command;
}

export interface CommandResult {
  code: number;
  output: string;
}

const PIN_MISMATCH =
  "The NAS certificate does not match the saved pin, so nothing was sent to it. " +
  "If the certificate was renewed, update the pin under Settings → Servers; if it was not, do not trust this connection.";

const CONNECT_WAIT = 700;
const STEP_WAIT = 150;
const CHUNK_WAIT = 20;
const TIMEOUT = 30_000;
/** A move between datasets copies every byte. It is given the time that takes. */
export const LONG_TIMEOUT = 12 * 60 * 60_000;
/** One base64 line typed into the shell. Short enough for any line editor. */
const CHUNK = 768;
/** What one `sh -c` argument may hold on Linux is 128 KiB; stay well inside it. */
export const MAX_SCRIPT = 90_000;

/**
 * How a command reaches the NAS, and why it is not typed.
 *
 * The shell endpoint is a pseudo-terminal with an interactive shell on it, and
 * a line editor acts on what is typed before the shell's parser sees a quote.
 * Refusing control characters closed the obvious hole; it did not close the
 * one behind it. In a locale that is not UTF-8, bash's readline reads the
 * second byte of an ordinary "£" as Meta-#, which comments the line out,
 * accepts it, and leaves the rest of the "quoted" argument as a command line
 * of its own.
 *
 * So nothing a person supplied is typed any more. The command is built here,
 * base64-encoded, and what goes down the terminal is a line of a fixed shape
 * made of nothing but [A-Za-z0-9+/=] and this file's own words. The NAS
 * decodes it and hands it to `sh`, which is a parser and not a line editor.
 *
 * The finish line carries a random number minted for this one run, printed in
 * two pieces. The echo of what was typed never contains it whole, and output —
 * a file name, an error message — cannot contain it at all, so neither can be
 * mistaken for the command having finished.
 */
export interface ShellTarget {
  /** wss://nas/websocket/shell */
  url: string;
  fingerprint: string | null;
  token: string;
  /** The account's password, for sudo. Typed only if sudo asks. */
  password?: string | null;
}

export interface Mark {
  index: number;
  code: number;
  output: string;
}

export interface RunOptions {
  sudo?: boolean;
  timeoutMs?: number;
  /** Ends the run early: the browser went away. The command is interrupted. */
  signal?: AbortSignal;
  /** Called for each `mark` the script prints, as it happens. */
  onMark?: (mark: Mark) => void;
  /** Keep everything printed, rather than the last few readable lines. */
  capture?: boolean;
  /** Give up if the NAS prints more than this. */
  maxBytes?: number;
  /** For tests, where the shell is local and ready at once. */
  connectWait?: number;
}

const nonce = (): string => randomBytes(8).toString("hex");

/** The shell line that prints `__EZ_<nonce>_<tail>` without ever containing it. */
const say = (n: string, tail: string, arg = ""): string =>
  `printf '\\n__EZ'; printf '_%s_${tail}__\\n' ${n}${arg ? ` ${arg}` : ""}`;

/** Inside a script: record that step `index` finished, with its exit status. */
export const markLine = (n: string, index: number): string => `printf '\\n__EZ_${n}_I${index}_%s__\\n' "$?"`;

/**
 * Run a script on the NAS and wait for it.
 *
 * Exported for the tests, which point it at a real shell on a real
 * pseudo-terminal: the only way to know what a line editor does with a line
 * is to type the line.
 */
export function runOn(target: ShellTarget, script: string, opts: RunOptions = {}): Promise<CommandResult> {
  return runScript(target, () => script, nonce(), opts);
}

function runScript(
  target: ShellTarget,
  build: (nonce: string) => string,
  n: string,
  opts: RunOptions,
): Promise<CommandResult> {
  const script = build(n);
  if (Buffer.byteLength(script) > MAX_SCRIPT) {
    return Promise.reject(new Error("That is too much to do in one go. Select fewer items."));
  }
  const encoded = Buffer.from(script, "utf8").toString("base64");
  const lines: string[] = ["unset HISTFILE; stty -echo", "__ez="];
  for (let i = 0; i < encoded.length; i += CHUNK) lines.push(`__ez="\${__ez}${encoded.slice(i, i + CHUNK)}"`);
  const decode = `printf %s "$__ez" | base64 -d`;
  const body = opts.sudo
    ? `sudo -k -S -p "$(printf '__EZ'; printf '_%s_PW__' ${n})" -- sh -c "$(${decode})"`
    : `${decode} | sh`;
  lines.push(`stty -echo; ${body}; __rc=$?; unset __ez; stty echo; ${say(n, "%s", '"$__rc"')}`);

  const timeoutMs = opts.timeoutMs ?? TIMEOUT;
  const maxBytes = opts.maxBytes ?? 8 * 1024 * 1024;
  const password = opts.sudo ? (target.password ?? "") : "";
  const marker = new RegExp(`__EZ_${n}_(PW|I(\\d+)_(\\d+)|(\\d+))__`, "g");
  const KEEP = 64; // longer than any marker; what a frame boundary may have split

  return new Promise<CommandResult>((resolve, reject) => {
    const ws = new WebSocket(target.url, { rejectUnauthorized: false });
    const send = (text: string) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.from(text, "utf8"), { binary: true });
    };
    // One decoder for the whole stream: a character split across two frames
    // is one character, not two pieces of rubbish.
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let scanFrom = 0;
    let segmentFrom = 0;
    let ready = false;
    let settled = false;
    let prompts = 0;
    const timers: Array<ReturnType<typeof setTimeout>> = [];

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const t of timers) clearTimeout(t);
      opts.signal?.removeEventListener("abort", onAbort);
      ws.close();
      fn();
    };
    const fail = (message: string) => finish(() => reject(new Error(message)));

    const timer = setTimeout(() => fail("The NAS did not answer in time."), timeoutMs);

    const onAbort = () => {
      // Ctrl-C for whatever is running, then hang up — which the shell passes
      // on to anything still attached to the terminal.
      send("\x03");
      fail("Stopped.");
    };
    if (opts.signal?.aborted) {
      onAbort();
      return;
    }
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    // Checked at the upgrade, before the token goes out on "open" and long
    // before the account's password could be typed.
    verifyPinOnUpgrade(ws, target.fingerprint, () => fail(PIN_MISMATCH));

    ws.on("open", () => {
      ws.send(JSON.stringify({ token: target.token, options: { command: "", tty_size: { rows: 24, cols: 400 } } }));
    });

    const tidy = (raw: string): string => (opts.capture ? between(raw) : clean(raw, password));

    ws.on("message", (raw) => {
      if (settled) return;
      const text = decoder.decode(raw as Buffer, { stream: true });

      if (!ready) {
        // A refusal is an answer. Waiting out the clock for it told the
        // person "did not answer in time" about a NAS that had said no.
        if (text.includes('"failed"')) {
          fail("The NAS refused the shell session.");
          return;
        }
        if (!text.includes('"connected"')) return;
        ready = true;
        let at = opts.connectWait ?? CONNECT_WAIT;
        lines.forEach((line, i) => {
          timers.push(setTimeout(() => send(`${line}\r`), at));
          at += i === 0 || i === lines.length - 2 ? STEP_WAIT : CHUNK_WAIT;
        });
        return;
      }

      buffer += text;
      if (buffer.length > maxBytes) {
        fail("The NAS printed far more than this was expecting, so it was stopped.");
        return;
      }

      // Only what is new is searched, plus the few characters a frame boundary
      // may have cut a marker across. Searching the whole buffer on every
      // frame made a long listing quadratic, and one search could hold up the
      // console for everybody.
      marker.lastIndex = Math.max(0, scanFrom);
      for (let m = marker.exec(buffer); m; m = marker.exec(buffer)) {
        const before = buffer.slice(segmentFrom, m.index);
        segmentFrom = scanFrom = m.index + m[0].length;
        if (m[1] === "PW") {
          prompts += 1;
          // Asked twice means the first answer was wrong. Typing it again
          // only spends another failed sign-in against the NAS account.
          if (prompts > 1 || !password) {
            fail(
              password
                ? "The NAS did not accept the saved account password. Update it under Settings → Servers."
                : "This needs the NAS account's password, which is not saved for this server.",
            );
            return;
          }
          // Only now, and only because sudo asked. An account that needs no
          // password is never sent one — it would arrive at the shell as a
          // command line.
          send(`${password}\r`);
          continue;
        }
        if (m[2] !== undefined) {
          opts.onMark?.({ index: Number(m[2]), code: Number(m[3]), output: clean(before, password) });
          continue;
        }
        const code = Number(m[4]);
        finish(() => resolve({ code, output: tidy(opts.capture ? buffer.slice(0, m.index) : before) }));
        return;
      }
      scanFrom = Math.max(scanFrom, buffer.length - KEEP);
    });

    ws.on("error", (e) => fail(`Could not reach the NAS shell: ${e.message}`));
    ws.on("close", () => fail("The NAS closed the shell before the command finished."));
  });
}

async function targetFor(conn: store.Connection, withPassword: boolean): Promise<ShellTarget> {
  const password = withPassword ? store.sudoPasswordFor(conn) : null;
  if (withPassword && !password) {
    throw new Error(
      "This needs the NAS account's password, which is not saved for this server. Add it under Settings → Servers.",
    );
  }
  const token = await store.clientFor(conn).call<string>("auth.generate_token", [300, {}, false]);
  return {
    url: conn.url.replace(/\/api\/current$/, "/websocket/shell"),
    fingerprint: conn.fingerprint,
    token,
    password,
  };
}

/** Run one command as root and return its exit status. */
export async function run(conn: store.Connection, command: string, timeoutMs = TIMEOUT): Promise<CommandResult> {
  typed(command);
  return runOn(await targetFor(conn, true), command, { sudo: true, timeoutMs });
}

/**
 * Run several commands as root in one shell session.
 *
 * Each used to be a session of its own: a token, a connection, a second and a
 * half of waiting for the prompt, and a sudo. Two hundred files took five
 * minutes and two hundred sign-ins. One script does them in turn and reports
 * each as it finishes.
 */
export async function runBatch(
  conn: store.Connection,
  commands: string[],
  opts: BatchOptions = {},
): Promise<CommandResult[]> {
  commands.forEach(typed);
  return batchOn(await targetFor(conn, true), commands, { sudo: true, ...opts });
}

export interface BatchOptions {
  timeoutMs?: number;
  onItem?: (mark: Mark) => void;
  signal?: AbortSignal;
  sudo?: boolean;
  connectWait?: number;
}

/** runBatch against a given shell. Split out so it can be pointed at a test one. */
export async function batchOn(
  target: ShellTarget,
  commands: string[],
  opts: BatchOptions = {},
): Promise<CommandResult[]> {
  const results: CommandResult[] = [];
  const n = nonce();
  // Each command in a subshell, so one that calls `exit` ends itself and not
  // the script — and with it every command after.
  const build = (): string => commands.map((c, i) => `( ${c} )\n${markLine(n, i)}`).join("\n");
  await runScript(target, build, n, {
    sudo: opts.sudo,
    timeoutMs: opts.timeoutMs ?? LONG_TIMEOUT,
    signal: opts.signal,
    connectWait: opts.connectWait,
    onMark: (mark) => {
      results[mark.index] = { code: mark.code, output: mark.output };
      opts.onItem?.(mark);
    },
  });
  return commands.map((_, i) => results[i] ?? { code: 1, output: "The NAS did not report on this item." });
}

/**
 * Run a command as the API user and hand back everything it printed.
 *
 * No sudo and no password: this is what search uses, and search is open to
 * every account. The caller is expected to make the output terminal-safe;
 * this arrives over a pseudo-terminal, which mangles anything that looks like
 * a control code. See base64Command in search.ts.
 */
export async function runCapture(
  conn: store.Connection,
  command: string,
  timeoutMs = TIMEOUT,
  signal?: AbortSignal,
): Promise<CommandResult> {
  typed(command);
  return runOn(await targetFor(conn, false), command, { capture: true, timeoutMs, signal });
}

/**
 * What the command printed, without the shell's own noise around it.
 *
 * Escape sequences are stripped for the same reason clean() strips them, but
 * nothing else is dropped — the caller asked for the whole output.
 */
function between(raw: string): string {
  return (
    raw
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b[>=]/g, "")
      .replace(/\r/g, "")
  );
}

/**
 * The readable part of what the shell said.
 *
 * Terminal output is full of cursor moves, colour codes and the prompt being
 * redrawn. What a caller wants is the one line where mv explained itself. The
 * password is scrubbed as a belt-and-braces measure: echo is already off, but
 * this string must never be the thing that leaks it.
 */
function clean(raw: string, password: string): string {
  return (
    (password ? raw.split(password).join("********") : raw)
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b[>=]/g, "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.includes("__EZ") && !l.includes("__ez") && !/^%?\s*$/.test(l) && !/\[~\]\$/.test(l))
      .slice(-4)
      .join("; ")
  );
}

/**
 * Move one path to another, refusing to replace anything.
 *
 * `mv -n` alone is not enough to report on: it declines to overwrite, which is
 * the behaviour we want, but it then exits 0 exactly as if it had moved the
 * file. A caller cannot tell the two apart, so a refused move was reported to
 * the browser as a completed one and the file appeared not to have moved for
 * no stated reason.
 *
 * Testing for the destination first gives a distinct exit code to report. The
 * -n stays as the guarantee: if something does appear in the gap between the
 * test and the move, the worst case is a move that quietly does not happen,
 * never one that overwrites.
 */
const MOVE_SCRIPT = 'if [ -e "$2" ]; then exit 17; fi; exec mv -n -- "$1" "$2"';
export const EXISTS = 17;

export const moveCommand = (from: string, to: string): string =>
  `sh -c ${shellQuote(MOVE_SCRIPT)} mv ${shellQuote(from)} ${shellQuote(to)}`;

/**
 * Move into the recycle bin, keeping the original location.
 *
 * Two things have to survive a delete for a restore to be possible: what the
 * thing was called, and where it lived. The bin therefore mirrors the original
 * path underneath it — /mnt/tank/photos/cat.jpg becomes
 * /mnt/tank/.recycle/photos/cat.jpg — so restoring is the same move backwards
 * and needs no index file that could drift out of step with the folder.
 *
 * A name that already exists in the bin goes to `aside` rather than replacing
 * what is there: deleting two different files with the same name a week apart
 * must not lose the first one. The caller chooses `aside`, so it knows the
 * name without having to read it back through a terminal.
 *
 * The mirror folders are made with a umask of 077. They are root's, they hold
 * what other people deleted, and a file that was private only because of the
 * folder it sat in must not become readable by sitting in the bin.
 */
const RECYCLE_SCRIPT = [
  "set -e",
  'dst="$2"',
  '( umask 077; mkdir -p -- "$(dirname "$dst")" )',
  'if [ -e "$dst" ] || [ -L "$dst" ]; then dst="$3"; fi',
  'exec mv -n -- "$1" "$dst"',
].join("; ");

/** The suffix a second item of the same name gets in the bin. */
export const binnedSuffix = (at: Date = new Date()): string => `.binned-${stamp(at)}`;

function stamp(at: Date): string {
  const p = (v: number, w = 2) => String(v).padStart(w, "0");
  return (
    `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-` +
    `${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}${p(at.getMilliseconds(), 3)}`
  );
}

export const recycleCommand = (from: string, to: string, aside = `${to}${binnedSuffix()}`): string =>
  `sh -c ${shellQuote(RECYCLE_SCRIPT)} recycle ${shellQuote(from)} ${shellQuote(to)} ${shellQuote(aside)}`;

/**
 * Put something back.
 *
 * Never over what is there: if the name has been taken since, the item lands
 * beside it under `aside` and the exit status says so, so the browser can
 * send the person to the file that was actually written.
 *
 * A folder that no longer exists is made again, and handed to whoever owns
 * the nearest folder that still does. Made as root and left that way, the
 * people who use the share could see the restored folder and not open it.
 */
const RESTORE_SCRIPT = [
  "set -e",
  'd="$(dirname "$2")"; p="$d"; top=""',
  'while [ ! -e "$p" ]; do top="$p"; p="$(dirname "$p")"; done',
  'if [ -n "$top" ]; then mkdir -p -- "$d"; chown -R --reference="$p" -- "$top" 2>/dev/null || true; ' +
    'chmod -R --reference="$p" -- "$top" 2>/dev/null || true; fi',
  'if [ -e "$2" ] || [ -L "$2" ]; then mv -n -- "$1" "$3"; exit 18; fi',
  'exec mv -n -- "$1" "$2"',
].join("; ");
export const MOVED_ASIDE = 18;

export const restoreCommand = (from: string, to: string, aside: string): string =>
  `sh -c ${shellQuote(RESTORE_SCRIPT)} restore ${shellQuote(from)} ${shellQuote(to)} ${shellQuote(aside)}`;

/**
 * Empty a bin, or a folder inside one. Confined to a path at or under a
 * /.recycle by the caller.
 *
 * `find … -exec rm` rather than a glob: a glob that matches nothing is passed
 * to rm as a literal star, and the old line hid that — and every real failure
 * with it — behind `2>/dev/null; exit 0`. An emptying that did not happen was
 * reported as one that had.
 */
export const emptyBinCommand = (bin: string): string =>
  `sh -c ${shellQuote('[ -d "$1" ] || exit 0; exec find "$1" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +')} empty ${shellQuote(bin)}`;

/** Remove one file, quietly if it is not there. For an upload that did not finish. */
export const removeFileCommand = (path: string): string => `rm -f -- ${shellQuote(path)}`;

/** Replace `to` with `from` — the last step of an upload that arrived whole. */
export const replaceCommand = (from: string, to: string): string => `mv -f -- ${shellQuote(from)} ${shellQuote(to)}`;

/** Turn a non-zero exit into the message the shell actually printed. */
export function orThrow(result: CommandResult, fallback: string): void {
  if (result.code === 0) return;
  if (result.code === EXISTS) throw new Error("Something with that name is already there.");
  const said = result.output.replace(/^.*?:\s*(?=cannot|failed|permission)/i, "");
  throw new Error(said || `${fallback} (exit ${result.code})`);
}

/** The same, as a sentence rather than a throw. Null when it worked. */
export function errorOf(result: CommandResult, fallback: string): string | null {
  try {
    orThrow(result, fallback);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}
