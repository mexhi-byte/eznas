import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

/**
 * What the build calls itself, wherever it was started from.
 *
 * version.ts runs at import, so each case imports it afresh.
 */

const dir = mkdtempSync(join(tmpdir(), "eznas-elsewhere-"));
const channel = process.env.RELEASE_CHANNEL;

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  if (channel === undefined) delete process.env.RELEASE_CHANNEL;
  else process.env.RELEASE_CHANNEL = channel;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("the version", () => {
  it("is read from beside the code, not from the folder the console was started in", async () => {
    // `cd /tmp && node /opt/eznas/dist/server/index.js` died here, looking
    // for /tmp/package.json.
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    vi.resetModules();
    const { VERSION } = await import("../server/version.js");
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });

  it('calls a checkout started by hand "source", not "demo"', async () => {
    delete process.env.RELEASE_CHANNEL;
    vi.resetModules();
    expect((await import("../server/version.js")).CHANNEL).toBe("source");
  });

  it("takes the channel the packaging names", async () => {
    process.env.RELEASE_CHANNEL = "container";
    vi.resetModules();
    expect((await import("../server/version.js")).CHANNEL).toBe("container");
  });
});
