import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CHANNEL } from "./version.js";

const run = promisify(execFile);

/**
 * Updating this console from its own GitHub releases.
 *
 * The console manages a NAS, so it is the last thing anybody wants to babysit
 * over SSH. It checks the repository's published releases, compares them
 * against the version it is running, and can install one in place.
 *
 * Two rules make that safe enough to offer as a button:
 *
 *  - The current build is copied aside before anything is written, so a bad
 *    release is one command away from being undone rather than a restore from
 *    backup.
 *  - data/ is never touched. Connections, accounts, settings and the recycle
 *    cache live there, and an update that forgets which NAS it manages is
 *    indistinguishable from a broken one.
 */

const REPO = process.env.UPDATE_REPO ?? "mexhi-byte/eznas";
const ROOT = process.cwd();

/**
 * How this copy can be updated, and if it cannot update itself, what to do.
 *
 * Three ways to run the console, three answers. A git checkout can fetch a
 * tag and rebuild in place. A container has no source to rebuild from and
 * cannot replace its own image from the inside — the update is a pull done
 * by whatever started it, so the honest answer is to say so and say where.
 * Anything else — a tarball, a copied dist/ — is told how to fetch the next
 * one by hand.
 */
export function selfUpdateAbility(channel: string, hasGit: boolean): { canSelfUpdate: boolean; reason: string | null } {
  if (channel === "container") {
    return {
      canSelfUpdate: false,
      reason:
        "This console runs from a container image, which cannot replace itself from the inside. " +
        "Update it where it was installed: in TrueNAS under Apps → EzNAS → Update, or by running " +
        "the installer again on the NAS (sudo bash install.sh). Both pull the new image; your data is kept.",
    };
  }
  if (hasGit) return { canSelfUpdate: true, reason: null };
  return {
    canSelfUpdate: false,
    reason:
      "This copy was not installed from git, so it cannot update itself in place. " +
      "Each release includes a tarball of the build: download it, replace dist/ and package.json, and restart.",
  };
}

export interface Release {
  version: string;
  /** The tag exactly as published — "v1.2.0". What git has to be asked for. */
  tag: string;
  name: string;
  notes: string;
  url: string;
  publishedAt: string | null;
  prerelease: boolean;
}

/** "v0.4.0" and "0.4" both mean the same thing; compare them as numbers. */
function parse(v: string): { core: number[]; pre: string[] } {
  const [core, ...pre] = v.replace(/^v/i, "").split("+")[0].split("-");
  return {
    core: core.split(".").map((p) => Number(p) || 0),
    pre: pre.length ? pre.join("-").split(".") : [],
  };
}

/**
 * Semantic-version order, pre-releases included.
 *
 * "1.1.0-rc.1" used to be read as 1.1.0.0.1 — *newer* than 1.1.0 — so a
 * console running a release candidate was never offered the release it was a
 * candidate for. A version with a pre-release part comes before the same
 * version without one.
 */
export function isNewer(candidate: string, current: string): boolean {
  const a = parse(candidate);
  const b = parse(current);
  for (let i = 0; i < Math.max(a.core.length, b.core.length); i++) {
    const x = a.core[i] ?? 0;
    const y = b.core[i] ?? 0;
    if (x !== y) return x > y;
  }
  if (!a.pre.length || !b.pre.length) return !a.pre.length && b.pre.length > 0;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return false;
    if (y === undefined) return true;
    if (x === y) continue;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) > Number(y);
    if (nx !== ny) return ny;
    return x > y;
  }
  return false;
}

/**
 * Ask GitHub what has been published.
 *
 * Unauthenticated, which is rate-limited to 60 requests an hour per address —
 * ample for a check somebody presses, and the reason this is not polled on a
 * timer.
 */
export async function releases(): Promise<Release[]> {
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=10`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "eznas-console" },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) throw new Error(`The repository ${REPO} has no releases, or is private to this machine.`);
  if (!res.ok) throw new Error(`GitHub answered ${res.status}. It rate-limits unauthenticated checks to 60 an hour.`);

  const rows = (await res.json()) as Array<Record<string, unknown>>;
  return rows
    .filter((r) => r.draft !== true)
    .map((r) => ({
      version: String(r.tag_name ?? "").replace(/^v/i, ""),
      tag: String(r.tag_name ?? ""),
      name: String(r.name ?? r.tag_name ?? ""),
      notes: String(r.body ?? "").slice(0, 4000),
      url: String(r.html_url ?? ""),
      publishedAt: (r.published_at as string) ?? null,
      prerelease: r.prerelease === true,
    }));
}

export interface UpdateCheck {
  current: string;
  latest: Release | null;
  updateAvailable: boolean;
  canSelfUpdate: boolean;
  reason: string | null;
}

export async function check(current: string, channel: string = CHANNEL): Promise<UpdateCheck> {
  const all = await releases();
  const stable = all.filter((r) => !r.prerelease && r.version);
  const latest = stable[0] ?? null;
  const ability = selfUpdateAbility(channel, existsSync(join(ROOT, ".git")));
  return {
    current,
    latest,
    updateAvailable: !!latest && isNewer(latest.version, current),
    ...ability,
  };
}

/**
 * The published release a request is for, by its tag or its bare version.
 *
 * The browser is told versions with the "v" taken off, and sent that back —
 * so "Update to v1.2.0" asked git for a tag called `1.2.0`, which does not
 * exist, after the rollback copy had already been overwritten. And anything
 * that looked like a ref was accepted: a branch, a commit. What can be
 * installed is what has been published as a release, and nothing else.
 */
export function resolveRelease(wanted: string, published: Release[]): Release {
  const bare = wanted.trim().replace(/^v/i, "");
  const release = published.find((r) => r.tag && (r.tag === wanted.trim() || r.version === bare));
  if (!release) throw new Error(`"${wanted}" is not a published release of this console.`);
  // Still checked, though it came from GitHub: this string is handed to git.
  if (!/^[A-Za-z0-9][\w.-]{0,63}$/.test(release.tag)) throw new Error("That does not look like a release tag.");
  return release;
}

let updating = false;

/** The commands an update runs, so a test can stand in for git and npm. */
export type Runner = (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

const realRunner: Runner = (cmd, args) => run(cmd, args, { cwd: ROOT, timeout: 600_000, maxBuffer: 8 * 1024 * 1024 });

/**
 * Fetch a release, build it beside the running build, and swap.
 *
 * Deliberately a plain sequence of git and npm rather than anything clever: an
 * updater that is hard to reason about is one nobody trusts to run unattended,
 * and every step here is something an operator could type themselves.
 *
 * The new build goes into `dist.next`, not over `dist`. It used to be built
 * in place — so a release that failed to compile left a half-written build
 * serving, and the copy meant for rolling back had been replaced a moment
 * earlier. Now `dist` is not touched until there is a complete build to put
 * there, and a failure at any step puts the source back where it was.
 */
export async function apply(
  wanted: string,
  onLine: (line: string) => void,
  deps: {
    releases?: () => Promise<Release[]>;
    run?: Runner;
    ability?: () => { canSelfUpdate: boolean; reason: string | null };
  } = {},
): Promise<Release> {
  const ability = (deps.ability ?? (() => selfUpdateAbility(CHANNEL, existsSync(join(ROOT, ".git")))))();
  if (!ability.canSelfUpdate) throw new Error(ability.reason ?? "This copy cannot update itself.");
  // Two at once is two builds writing the same folders and two checkouts
  // racing: whichever finishes second wins, with the other's files mixed in.
  if (updating) throw new Error("An update is already running. Wait for it to finish.");
  updating = true;
  try {
    const release = resolveRelease(wanted, await (deps.releases ?? releases)());
    const exec = deps.run ?? realRunner;

    const step = async (label: string, cmd: string, args: string[]): Promise<string> => {
      onLine(`$ ${cmd} ${args.join(" ")}`);
      try {
        const { stdout, stderr } = await exec(cmd, args);
        for (const line of `${stdout}${stderr}`.split("\n").filter(Boolean).slice(-12)) onLine(line);
        return stdout;
      } catch (e) {
        const err = e as { stdout?: string; stderr?: string; message?: string };
        for (const line of `${err.stdout ?? ""}${err.stderr ?? ""}`.split("\n").filter(Boolean).slice(-12))
          onLine(line);
        throw new Error(`${label} failed: ${err.message ?? "unknown error"}`, { cause: e });
      }
    };

    const before = (await step("reading the current version", "git", ["rev-parse", "HEAD"])).trim();
    await step("fetching", "git", ["fetch", "--tags", "--force", "--depth", "50", "origin"]);
    let checkedOut = false;
    try {
      // refs/tags/…: a tag, even if a branch somewhere has the same name.
      await step("checking out", "git", ["checkout", "--force", `refs/tags/${release.tag}`]);
      checkedOut = true;
      // The full install, dev dependencies included.
      //
      // --omit=dev looks right for a server and is wrong here: this updates by
      // building from source, and vite and typescript — the two things the build
      // actually invokes — are dev dependencies. Omitting them installs cleanly
      // and then fails the next step with "vite: not found".
      await step("installing dependencies", "npm", ["ci", "--no-audit", "--no-fund"]);
      await step("clearing the build folder", "rm", ["-rf", "dist.next"]);
      await step("building the pages", "npx", ["vite", "build", "--outDir", "dist.next/web", "--emptyOutDir"]);
      await step("building the server", "npx", ["tsc", "-p", "tsconfig.server.json", "--outDir", "dist.next/server"]);
      // Only now, with a whole build in hand, is the running one moved aside.
      await step("keeping the old build", "sh", [
        "-c",
        "rm -rf dist.prev && if [ -d dist ]; then mv dist dist.prev; fi",
      ]);
      try {
        await step("putting the new build in place", "mv", ["dist.next", "dist"]);
      } catch (e) {
        await step("putting the old build back", "sh", ["-c", "[ -d dist ] || mv dist.prev dist"]).catch(
          () => undefined,
        );
        throw e;
      }
    } catch (e) {
      onLine(`Stopped: ${e instanceof Error ? e.message : String(e)}`);
      onLine("Putting things back as they were. The running build has not been changed.");
      await step("removing the unfinished build", "rm", ["-rf", "dist.next"]).catch(() => undefined);
      if (checkedOut && /^[0-9a-f]{7,64}$/.test(before)) {
        await step("returning to the previous version", "git", ["checkout", "--force", before]).catch(() => undefined);
        await step("restoring its dependencies", "npm", ["ci", "--no-audit", "--no-fund"]).catch(() => undefined);
      }
      throw e;
    }
    onLine("Done. Restart the service to run the new build. The previous build is kept in dist.prev.");
    return release;
  } finally {
    updating = false;
  }
}
