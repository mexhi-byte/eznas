import { describe, expect, it, vi } from "vitest";
import { apply, resolveRelease, type Release, type Runner } from "../server/self-update.js";

/**
 * Updating the console in place, with git and npm stood in for.
 */

const release = (tag: string): Release => ({
  tag,
  version: tag.replace(/^v/, ""),
  name: tag,
  notes: "",
  url: "",
  publishedAt: null,
  prerelease: false,
});
const published = [release("v1.2.0"), release("v1.1.0")];
const able = () => ({ canSelfUpdate: true, reason: null });

function runner(failOn?: RegExp) {
  const ran: string[] = [];
  const run: Runner = async (cmd, args) => {
    const line = `${cmd} ${args.join(" ")}`;
    ran.push(line);
    if (failOn?.test(line)) throw Object.assign(new Error("exit 1"), { stdout: "", stderr: "boom" });
    return { stdout: line.startsWith("git rev-parse") ? "0123abcd0123abcd\n" : "", stderr: "" };
  };
  return { ran, run };
}

describe("which release an update is for", () => {
  it("finds the real tag from the bare version the browser sends", () => {
    // "Update to v1.2.0" used to ask git for a tag called 1.2.0, which does not exist.
    expect(resolveRelease("1.2.0", published).tag).toBe("v1.2.0");
    expect(resolveRelease("v1.2.0", published).tag).toBe("v1.2.0");
  });

  it("refuses anything that is not a published release", () => {
    for (const ref of ["main", "0123abcd", "v9.9.9", "--upload-pack=x", "v1.2.0;rm -rf /"]) {
      expect(() => resolveRelease(ref, published)).toThrow(/not a published release/);
    }
  });
});

describe("applying an update", () => {
  it("checks out the tag, builds beside the running build, and only then swaps", async () => {
    const { ran, run } = runner();
    const done = await apply("1.2.0", () => {}, { releases: async () => published, run, ability: able });
    expect(done.tag).toBe("v1.2.0");
    expect(ran).toContain("git checkout --force refs/tags/v1.2.0");
    const build = ran.findIndex((l) => /tsc .*--outDir dist\.next\/server/.test(l));
    const aside = ran.findIndex((l) => /mv dist dist\.prev/.test(l));
    const swap = ran.indexOf("mv dist.next dist");
    expect(build).toBeGreaterThan(-1);
    expect(aside).toBeGreaterThan(build);
    expect(swap).toBeGreaterThan(aside);
    // Nothing builds into the folder that is serving.
    expect(ran.some((l) => l === "npm run build")).toBe(false);
  });

  it("leaves the running build alone and goes back when the build fails", async () => {
    const { ran, run } = runner(/vite build/);
    const lines: string[] = [];
    await expect(
      apply("1.2.0", (l) => lines.push(l), { releases: async () => published, run, ability: able }),
    ).rejects.toThrow(/building the pages failed/);
    expect(ran.some((l) => /dist\.prev/.test(l))).toBe(false);
    expect(ran).not.toContain("mv dist.next dist");
    expect(ran).toContain("git checkout --force 0123abcd0123abcd");
    expect(lines.join("\n")).toMatch(/running build has not been changed/);
  });

  it("does not run twice at once", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const slow: Runner = async () => {
      await gate;
      return { stdout: "0123abcd\n", stderr: "" };
    };
    const first = apply("1.2.0", () => {}, { releases: async () => published, run: slow, ability: able });
    await expect(
      apply("1.2.0", () => {}, { releases: async () => published, run: slow, ability: able }),
    ).rejects.toThrow(/already running/);
    open();
    await first;
    // And the lock is let go afterwards.
    const { run } = runner();
    await expect(
      apply("1.1.0", () => {}, { releases: async () => published, run, ability: able }),
    ).resolves.toBeTruthy();
  });

  it("does nothing at all for a copy that cannot update itself", async () => {
    const run = vi.fn();
    await expect(
      apply("1.2.0", () => {}, {
        releases: async () => published,
        run,
        ability: () => ({ canSelfUpdate: false, reason: "This console runs from a container image." }),
      }),
    ).rejects.toThrow(/container image/);
    expect(run).not.toHaveBeenCalled();
  });
});
