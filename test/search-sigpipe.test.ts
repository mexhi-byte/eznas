import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base64Command, boundedFind, readBounded } from "../server/search.js";

/**
 * Where SIGPIPE is ignored — a CI runner, and any shell started by something
 * that ignores it — a command cut short by `head` does not die: it complains
 * on stderr. That text used to land inside the fenced payload and the search
 * came back as "not our output". Found by the first CI run on Linux.
 */
describe("a search cut short where SIGPIPE is ignored", () => {
  const gnu =
    spawnSync("sh", ["-c", "printf 'a\\0b\\0' | head -z -n 1 >/dev/null 2>&1 && timeout 5 true"]).status === 0;

  it.skipIf(!gnu)("still reads as a result that was cut at the count", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "eznas-sigpipe-")), "many");
    mkdirSync(dir);
    for (let i = 1; i <= 60; i++) writeFileSync(join(dir, `hit${i}.txt`), "");
    const line = base64Command(boundedFind(dir, "hit", { maxResults: 10, maxMs: 20_000 }));
    // stderr merged into stdout, as a terminal would show it.
    const out = spawnSync("sh", ["-c", `trap '' PIPE; { ${line}; } 2>&1`]).stdout.toString();
    const read = readBounded(out, 10);
    expect(read.ok, out.slice(0, 400)).toBe(true);
    expect(read.paths).toHaveLength(10);
    expect(read.cut).toBe("count");
  });
});
