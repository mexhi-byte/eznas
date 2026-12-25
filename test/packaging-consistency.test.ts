import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The files a release is made of, checked against each other.
 *
 * None of this is code that runs in the console, which is why it went wrong
 * quietly: an action pinned by a tag that can be moved, a write token in scope
 * while dependencies install, a Custom App file on "latest", an example env
 * file whose placeholder secret worked. Each rule here was broken in 1.1.0.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

describe("the workflows", () => {
  const files = readdirSync(join(ROOT, ".github/workflows")).map((f) => `.github/workflows/${f}`);

  it("pin every action by commit, with the version beside it", () => {
    for (const file of files) {
      const uses = read(file)
        .split("\n")
        .filter((l) => /^\s*(-\s+)?uses:/.test(l));
      expect(uses.length).toBeGreaterThan(0);
      for (const line of uses) expect(line, file).toMatch(/uses: [\w./-]+@[0-9a-f]{40} # v\d/);
    }
  });

  it("give the job that runs npm a token that can only read", () => {
    const release = read(".github/workflows/release.yml");
    // Nothing granted to the workflow as a whole.
    expect(release).toMatch(/^permissions: \{\}$/m);
    const verify = release.slice(release.indexOf("\n  verify:"), release.indexOf("\n  publish:"));
    const publish = release
      .slice(release.indexOf("\n  publish:"))
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("#"))
      .join("\n");
    expect(verify).toContain("contents: read");
    expect(verify).not.toMatch(/: write/);
    expect(verify).toContain("npm ci");
    expect(verify).toContain("npm run e2e");
    expect(verify).toContain("merge-base --is-ancestor");
    expect(publish).toContain("needs: verify");
    expect(publish).not.toMatch(/\bnpm (ci|install|run|test)\b/);
    expect(publish).toContain("cosign sign");
  });
});

describe("the image", () => {
  it("is built on a base named by digest, the same one in both stages", () => {
    const from = read("Dockerfile")
      .split("\n")
      .filter((l) => l.startsWith("FROM "));
    expect(from).toHaveLength(2);
    const digests = from.map((l) => /node:22-alpine@(sha256:[0-9a-f]{64})/.exec(l)?.[1]);
    expect(digests[0]).toBeTruthy();
    expect(digests[1]).toBe(digests[0]);
  });

  it("does not hand the code to the user the console runs as", () => {
    // Instructions only: the comments explain what used to be done.
    const instructions = read("Dockerfile")
      .split("\n")
      .filter((l) => !l.trimStart().startsWith("#"))
      .join("\n");
    expect(instructions).not.toMatch(/chown[^&\n]*\/app/);
    expect(instructions).toMatch(/chown node:node \/data/);
  });
});

describe("the Custom App file", () => {
  const yaml = read("deploy/truenas-custom-app.yaml");

  it("names the release this repository is at, not a tag that moves", () => {
    const { version } = JSON.parse(read("package.json")) as { version: string };
    expect(yaml).toContain(`image: ghcr.io/mexhi-byte/eznas:${version}\n`);
  });

  it("drops capabilities and locks the filesystem, as the installer does", () => {
    const install = read("install.sh");
    for (const cap of ["CHOWN", "DAC_OVERRIDE", "SETUID", "SETGID"]) {
      expect(yaml).toContain(`- ${cap}`);
      expect(install).toContain(`--cap-add ${cap}`);
    }
    expect(yaml).toMatch(/cap_drop:\n\s+- ALL/);
    expect(yaml).toContain("no-new-privileges:true");
    expect(yaml).toContain("read_only: true");
    expect(yaml).toContain("EZNAS_HOST_DIR");
  });
});

describe("what a new install is told to copy", () => {
  it("ships no SESSION_SECRET that would work", () => {
    const active = read(".env.example")
      .split("\n")
      .filter((l) => /^SESSION_SECRET=/.test(l));
    expect(active).toEqual([]);
  });

  it("is read by npm start, as the README says", () => {
    const { scripts } = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    expect(scripts.start).toContain("--env-file-if-exists=.env");
    expect(scripts["dev:server"]).toContain("--env-file-if-exists=.env");
    expect(scripts["dev:server"]).toContain("scripts/ts-resolve.mjs");
  });

  it("documents every variable the server reads", () => {
    const server = readdirSync(join(ROOT, "server"), { recursive: true })
      .map(String)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => read(`server/${f}`))
      .join("\n");
    const named = new Set<string>();
    for (const m of server.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) named.add(m[1]!);
    for (const m of server.matchAll(/dataFile\("([A-Z][A-Z0-9_]*)"/g)) named.add(m[1]!);
    const example = read(".env.example");
    const missing = [...named].filter((n) => !new RegExp(`^#?${n}=`, "m").test(example));
    expect(missing).toEqual([]);
  });
});
