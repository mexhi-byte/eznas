import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  batchOn,
  markLine,
  moveCommand,
  recycleCommand,
  restoreCommand,
  runOn,
  shellQuote,
  MOVED_ASIDE,
} from "../server/nas-exec.js";
import { base64Command, boundedFind, findCommand, readBounded } from "../server/search.js";

/**
 * The command runner, typed into a real shell on a real pseudo-terminal.
 *
 * Everything this file is about happens in a line editor, and a line editor
 * cannot be reasoned about from the outside: the audit's injection was found
 * by typing a line and watching what bash did with it. So this stands up what
 * TrueNAS stands up — an interactive shell on a pty behind a WebSocket — and
 * types at it.
 */

const PTY = `
import os, pty, sys
os.environ["PS1"] = "nas$ "
pty.spawn(sys.argv[1:])
`;

const hasShell = (name: string) => spawnSync("sh", ["-c", `command -v ${name}`]).status === 0;
const usable = hasShell("python3") && hasShell("bash") && hasShell("base64");

/**
 * GNU `head -z` and `timeout`, which the NAS has and a Mac does not — unless
 * they are installed under a g- prefix, in which case a folder of links puts
 * them on the path under the names the command uses.
 */
function gnuTools(dir: string): string | null {
  const works = (head: string, timeout: string) =>
    spawnSync("sh", ["-c", `printf 'a\\0b\\0' | ${head} -z -n 1 >/dev/null 2>&1 && ${timeout} 5 true`]).status === 0;
  if (works("head", "timeout")) return "";
  if (!works("ghead", "gtimeout")) return null;
  const bin = join(dir, "gnu");
  mkdirSync(bin, { recursive: true });
  for (const name of ["head", "timeout"]) {
    const real = spawnSync("sh", ["-c", `command -v g${name}`])
      .stdout.toString()
      .trim();
    symlinkSync(real, join(bin, name));
  }
  return bin;
}

interface FakeNas {
  url: string;
  close(): Promise<void>;
}

/** A NAS shell endpoint: `argv` on a pty, in the given locale. */
function shellServer(argv: string[], env: Record<string, string>): Promise<FakeNas> {
  const http: Server = createServer();
  const wss = new WebSocketServer({ server: http });
  const children = new Set<ChildProcess>();
  wss.on("connection", (ws) => {
    let child: ChildProcess | null = null;
    ws.on("message", (raw) => {
      if (!child) {
        child = spawn("python3", ["-c", PTY, ...argv], { env: { ...process.env, ...env }, cwd: env.HOME });
        children.add(child);
        child.stdout!.on("data", (d: Buffer) => ws.readyState === ws.OPEN && ws.send(d));
        child.on("exit", () => ws.close());
        // The shell may be gone before the last keystrokes reach it. That is
        // the end of the session, not a failure of the test run.
        child.stdin!.on("error", () => undefined);
        ws.send(JSON.stringify({ msg: "connected", id: "pty" }));
        return;
      }
      if (child.exitCode === null && child.stdin!.writable) child.stdin!.write(raw as Buffer);
    });
    ws.on("close", () => child?.kill("SIGHUP"));
  });
  return new Promise((resolve) =>
    http.listen(0, "127.0.0.1", () => {
      const port = (http.address() as { port: number }).port;
      resolve({
        url: `ws://127.0.0.1:${port}/websocket/shell`,
        close: () =>
          new Promise<void>((done) => {
            for (const c of children) c.kill("SIGKILL");
            wss.close();
            http.close(() => done());
          }),
      });
    }),
  );
}

describe.skipIf(!usable)("the command runner on a real terminal", () => {
  let dir = "";
  let bashC: FakeNas;
  let target: { url: string; fingerprint: null; token: string };
  const quick = { connectWait: 250, timeoutMs: 15_000 };
  let gnu: string | null = null;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "eznas-pty-"));
    // The locale the audit's injection needs: not UTF-8, so readline reads
    // the bytes of "£" one at a time and the second is Meta-#.
    gnu = gnuTools(dir);
    bashC = await shellServer(["bash", "--norc", "--noprofile", "-i"], {
      LC_ALL: "C",
      LANG: "C",
      HOME: dir,
      ...(gnu ? { PATH: `${gnu}:${process.env.PATH}` } : {}),
    });
    target = { url: bashC.url, fingerprint: null, token: "t" };
  });
  afterAll(async () => {
    await bashC?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("returns the exit status and the output of a command", async () => {
    const ok = await runOn(target, "printf hello; exit 0", { ...quick, capture: true });
    expect(ok.code).toBe(0);
    expect(ok.output).toContain("hello");
    const bad = await runOn(target, "exit 7", quick);
    expect(bad.code).toBe(7);
  });

  it("does not run a command hidden in a search for £…#", async () => {
    // The audit's query, word for word in shape: in bash under LC_ALL=C the
    // second byte of £ commented out the typed line and the rest ran.
    const query = `a£touch ${dir}/PWNED #`;
    writeFileSync(join(dir, "plain.txt"), "x");
    const result = await runOn(target, base64Command(findCommand(dir, query)), { ...quick, capture: true });
    expect(result.code).toBe(0);
    expect(existsSync(join(dir, "PWNED"))).toBe(false);
  });

  it("is not fooled by output that looks like the old finish marker", async () => {
    const result = await runOn(target, "printf '__TNUI_RC_0__\\n__EZ_0000000000000000_0__\\n'; exit 3", quick);
    expect(result.code).toBe(3);
  });

  it("carries a script far longer than one terminal line", async () => {
    const long = `x=${shellQuote("y".repeat(20_000))}; printf %s "\${#x}"`;
    const result = await runOn(target, long, { ...quick, capture: true });
    expect(result.output).toContain("20000");
  });

  it("runs a batch in one session and reports each step", async () => {
    writeFileSync(join(dir, "one"), "1");
    const seen: number[] = [];
    const results = await batchOn(
      target,
      [
        moveCommand(join(dir, "one"), join(dir, "two")),
        moveCommand(join(dir, "missing"), join(dir, "x")),
        "exit 5",
        "true",
      ],
      { connectWait: 250, timeoutMs: 15_000, onItem: (m) => seen.push(m.index) },
    );
    expect(results.map((r) => r.code)).toEqual([0, 1, 5, 0]);
    expect(seen).toEqual([0, 1, 2, 3]);
    expect(results[1]!.output).toMatch(/missing|No such file/);
    expect(existsSync(join(dir, "two"))).toBe(true);
  });

  it("ignores a step marker that does not carry this run's number", async () => {
    const marks: unknown[] = [];
    await runOn(target, `true\n${markLine("deadbeefdeadbeef", 0)}`, { ...quick, onMark: (m) => marks.push(m) });
    expect(marks).toEqual([]);
  });

  it("moves, bins and restores without overwriting", async () => {
    const a = join(dir, "a.txt");
    const b = join(dir, "sub", "b.txt");
    writeFileSync(a, "first");
    expect((await runOn(target, moveCommand(a, join(dir, "moved.txt")), quick)).code).toBe(0);
    expect(existsSync(join(dir, "moved.txt"))).toBe(true);

    // Into a bin whose mirror folder does not exist yet.
    const binned = join(dir, ".recycle", "moved.txt");
    expect((await runOn(target, recycleCommand(join(dir, "moved.txt"), binned), quick)).code).toBe(0);
    expect(existsSync(binned)).toBe(true);

    // A second item of the same name goes beside the first, not over it.
    writeFileSync(join(dir, "moved.txt"), "second");
    const aside = `${binned}.binned-test`;
    expect((await runOn(target, recycleCommand(join(dir, "moved.txt"), binned, aside), quick)).code).toBe(0);
    expect(existsSync(aside)).toBe(true);

    // Back out, into a folder that has to be made, then again onto a taken name.
    expect((await runOn(target, restoreCommand(binned, b, `${b}.restored`), quick)).code).toBe(0);
    expect(existsSync(b)).toBe(true);
    const again = await runOn(target, restoreCommand(aside, b, `${b}.restored`), quick);
    expect(again.code).toBe(MOVED_ASIDE);
    expect(existsSync(`${b}.restored`)).toBe(true);
  });

  it("stops a search at the number of results asked for and says so", async (ctx) => {
    if (gnu === null) return ctx.skip();
    const many = join(dir, "many");
    spawnSync("sh", ["-c", `mkdir -p ${many} && cd ${many} && for i in $(seq 1 60); do : > hit$i.txt; done`]);
    const result = await runOn(target, base64Command(boundedFind(many, "hit", { maxResults: 10, maxMs: 20_000 })), {
      ...quick,
      capture: true,
    });
    const read = readBounded(result.output, 10);
    expect(read.ok, `the shell printed: ${JSON.stringify(result).slice(0, 1500)}`).toBe(true);
    expect(read.paths).toHaveLength(10);
    expect(read.cut).toBe("count");

    const few = await runOn(target, base64Command(boundedFind(many, "hit1.txt", { maxResults: 10, maxMs: 20_000 })), {
      ...quick,
      capture: true,
    });
    expect(readBounded(few.output, 10)).toMatchObject({ ok: true, cut: null, paths: [join(many, "hit1.txt")] });
  });

  it("says when a search was stopped by the clock", async (ctx) => {
    if (gnu === null) return ctx.skip();
    // A fifo nobody writes to: find blocks on nothing, but `sleep` stands in
    // for a pool too large to read in the time allowed.
    const slow = `( timeout 1 sleep 5; printf '__EZRC_%s\\0' "$?" ) | head -z -n 11 | head -c 4096`;
    const result = await runOn(target, base64Command(slow), { ...quick, capture: true });
    expect(readBounded(result.output, 10)).toMatchObject({ ok: true, cut: "time", paths: [] });
  });

  it("does not call a shell without the tools an empty result", () => {
    const b64 = (s: string) => `__B64_BEGIN__${Buffer.from(s).toString("base64")}__B64_END__`;
    expect(readBounded(b64("__EZRC_127\0"), 10).ok).toBe(false);
    expect(readBounded("no such command", 10).ok).toBe(false);
    expect(readBounded(b64("__EZRC_0\0"), 10)).toEqual({ ok: true, paths: [], cut: null });
  });

  it("interrupts the command when the caller goes away", async () => {
    const stop = new AbortController();
    const running = runOn(target, "sleep 30", { ...quick, signal: stop.signal });
    setTimeout(() => stop.abort(), 900);
    await expect(running).rejects.toThrow(/Stopped/);
  });
});

/*
 * sudo, stood in for by a script that behaves as sudo does where it matters:
 * it prints the prompt it was given, reads one line, and either runs the
 * command or asks again. The real one cannot be driven from a test.
 */
const SUDO = `#!/bin/sh
# sudo -k -S -p PROMPT -- sh -c SCRIPT
prompt="$4"; shift 5
if [ -n "$SUDO_NOPASSWD" ]; then exec "$@"; fi
printf %s "$prompt" >&2
IFS= read -r pw
if [ "$pw" != "$SUDO_EXPECTS" ]; then printf %s "$prompt" >&2; IFS= read -r pw; exit 1; fi
exec "$@"
`;

describe.skipIf(!usable)("the command runner and sudo", () => {
  let dir = "";
  const servers: FakeNas[] = [];
  const quick = { connectWait: 250, timeoutMs: 15_000, sudo: true };

  async function shellWith(env: Record<string, string>) {
    const nas = await shellServer(["bash", "--norc", "--noprofile", "-i"], {
      LC_ALL: "C",
      HOME: dir,
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      ...env,
    });
    servers.push(nas);
    return nas.url;
  }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "eznas-sudo-"));
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "sudo"), SUDO, { mode: 0o755 });
  });
  afterAll(async () => {
    for (const s of servers) await s.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("answers the prompt when sudo asks, and keeps the password out of what it returns", async () => {
    const url = await shellWith({ SUDO_EXPECTS: "s3cret-pass" });
    const result = await runOn(
      { url, fingerprint: null, token: "t", password: "s3cret-pass" },
      `: > ${shellQuote(join(dir, "ran"))}; echo it worked; exit 3`,
      quick,
    );
    expect(result.code).toBe(3);
    expect(existsSync(join(dir, "ran"))).toBe(true);
    expect(result.output).not.toContain("s3cret-pass");
  });

  it("stops at once when the saved password is refused", async () => {
    const url = await shellWith({ SUDO_EXPECTS: "the-right-one" });
    const started = Date.now();
    await expect(
      runOn({ url, fingerprint: null, token: "t", password: "the-wrong-one" }, "true", quick),
    ).rejects.toThrow(/did not accept the saved account password/);
    expect(Date.now() - started).toBeLessThan(8000);
  });

  it("never types the password at an account that is not asked for one", async () => {
    // If it were typed, the shell would run it — so the password is a command
    // that leaves a mark.
    const leak = join(dir, "LEAK");
    const url = await shellWith({ SUDO_NOPASSWD: "1" });
    const result = await runOn(
      { url, fingerprint: null, token: "t", password: `touch ${leak}` },
      "sleep 1; exit 0",
      quick,
    );
    expect(result.code).toBe(0);
    await new Promise((r) => setTimeout(r, 300));
    expect(existsSync(leak)).toBe(false);
  });
});

/*
 * zsh is what a TrueNAS admin account gets by default, and it differs in the
 * one way that matters here: its line editor echoes what is typed whatever
 * `stty -echo` said. A finish marker that the typed line contained whole would
 * end the run before the command had started.
 */
describe.skipIf(!usable || !hasShell("zsh"))("the command runner on zsh", () => {
  let dir = "";
  let zsh: FakeNas;
  const quick = { connectWait: 400, timeoutMs: 15_000 };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "eznas-zsh-"));
    zsh = await shellServer(["zsh", "-f", "-i"], { LC_ALL: "C", LANG: "C", HOME: dir });
  });
  afterAll(async () => {
    await zsh?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("waits for the command rather than for its own echo", async () => {
    const target = { url: zsh.url, fingerprint: null, token: "t" };
    const result = await runOn(target, `sleep 1; : > ${shellQuote(join(dir, "done"))}; exit 4`, quick);
    expect(result.code).toBe(4);
    expect(existsSync(join(dir, "done"))).toBe(true);
    const out = await runOn(target, "printf 'a£b'", { ...quick, capture: true });
    expect(out.code).toBe(0);
  });
});
