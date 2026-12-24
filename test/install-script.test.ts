import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * install.sh, run for real against a Docker that is not there.
 *
 * The script's one unforgivable mistake is writing a new SESSION_SECRET for a
 * data folder that already has a key: the environment wins over the kept file,
 * and every stored API key stops decrypting. It did exactly that when run over
 * a Custom App install, which has data and no env file. These run the script
 * itself, with `docker`, `curl` and `id` replaced on PATH by stand-ins, and
 * read what it wrote.
 */

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "install.sh");

interface Fake {
  /** What the stand-in `docker inspect` says /data is mounted from, if anything. */
  mount?: string;
  /** The environment of the container that is "running" before the script. */
  env?: string[];
}

function sandbox(fake: Fake = {}) {
  const root = mkdtempSync(join(tmpdir(), "eznas-install-"));
  const bin = join(root, "bin");
  const base = join(root, "eznas");
  mkdirSync(bin);
  mkdirSync(join(base, "data"), { recursive: true });

  const calls = join(root, "docker-calls");
  writeFileSync(join(root, "mount"), fake.mount ?? "");
  writeFileSync(join(root, "env"), (fake.env ?? []).map((l) => `${l}\n`).join(""));

  // Enough of Docker to get the script from top to bottom: it answers the
  // two questions the script asks of a running container and accepts the rest.
  const docker = `#!/bin/sh
printf '%s\\n' "$*" >> "${calls}"
case "$1" in
  inspect)
    case "$*" in
      *Mounts*) m="$(cat "${join(root, "mount")}")"; [ -n "$m" ] || exit 1; printf '%s\\n' "$m" ;;
      *Config.Env*) [ -s "${join(root, "mount")}" ] || exit 1; cat "${join(root, "env")}" ;;
      *) exit 1 ;;
    esac ;;
  image) echo "9.9.9" ;;
esac
exit 0
`;
  for (const [name, body] of [
    ["docker", docker],
    ["curl", "#!/bin/sh\nexit 0\n"],
    // The script insists on root; everything else it asks `id` is not asked here.
    ["id", "#!/bin/sh\necho 0\n"],
  ] as const) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }

  const envFile = join(base, "eznas.env");
  return {
    base,
    data: join(base, "data"),
    envFile,
    run(...args: string[]) {
      const r = spawnSync("bash", [SCRIPT, "--dir", base, "--yes", ...args], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    },
    env: () => readFileSync(envFile, "utf8"),
    /** Lines that set something, without the comments explaining them. */
    settings: () =>
      readFileSync(envFile, "utf8")
        .split("\n")
        .filter((l) => l && !l.startsWith("#")),
    dockerCalls: () => (existsSync(calls) ? readFileSync(calls, "utf8") : ""),
  };
}

describe("install.sh on a machine with nothing installed", () => {
  it("writes a secret and a first password, and prints the password", () => {
    const s = sandbox();
    const r = s.run();
    expect(r.out).toContain("is running");
    expect(r.status).toBe(0);

    expect(s.env()).toMatch(/^SESSION_SECRET=[0-9a-f]{64}$/m);
    expect(s.env()).toMatch(/^UI_USERNAME=admin$/m);
    const password = /^UI_PASSWORD=(.+)$/m.exec(s.env())?.[1];
    expect(password).toBeTruthy();
    expect(r.out).toContain(`Password    ${password}`);
    expect(s.dockerCalls()).toContain(`--env-file ${s.envFile}`);
  });

  it("leaves the env file alone on the next run", () => {
    const s = sandbox();
    s.run();
    const first = s.env();
    const r = s.run();
    expect(r.status).toBe(0);
    expect(s.env()).toBe(first);
    expect(r.out).not.toContain("Password");
  });
});

describe("install.sh over a Custom App install", () => {
  it("writes no secret when the console kept its own key", () => {
    const s = sandbox();
    writeFileSync(join(s.data, "connections.json.key"), "kept-key\n");
    writeFileSync(join(s.data, "connections.json"), "[]");
    writeFileSync(join(s.data, "accounts.json"), "[]");

    const r = s.run();
    expect(r.status).toBe(0);
    expect(s.settings()).toEqual(["RELEASE_CHANNEL=container"]);
    expect(readFileSync(join(s.data, "connections.json.key"), "utf8")).toBe("kept-key\n");
  });

  it("prints no password, because the one it would print opens nothing", () => {
    const s = sandbox();
    writeFileSync(join(s.data, "accounts.json"), "[]");

    const r = s.run("--password", "typed-on-the-command-line");
    expect(r.status).toBe(0);
    expect(r.out).not.toContain("Password ");
    expect(r.out).not.toContain("typed-on-the-command-line");
    expect(r.out).toContain("--password was ignored");
    expect(s.env()).not.toContain("UI_PASSWORD");
    expect(s.env()).not.toContain("SESSION_SECRET=");
  });

  it("carries over a secret the running container was given", () => {
    // The YAML allows SESSION_SECRET to be set by hand. Then there is no key
    // file, and writing nothing would lose the secret with the container.
    const s = sandbox();
    writeFileSync(join(s.data, "accounts.json"), "[]");
    writeFileSync(join(s.data, "connections.json"), "[]");
    writeFileSync(join(s.base, "..", "mount"), s.data);
    writeFileSync(join(s.base, "..", "env"), "PUID=1000\nSESSION_SECRET=chosen-by-hand\nTZ=Etc/UTC\n");

    const r = s.run();
    expect(r.status).toBe(0);
    expect(s.settings()).toEqual(["SESSION_SECRET=chosen-by-hand", "RELEASE_CHANNEL=container"]);
  });

  it("does not take a secret from a container that keeps its data elsewhere", () => {
    const s = sandbox({ mount: "/mnt/other/eznas/data", env: ["SESSION_SECRET=someone-elses"] });
    writeFileSync(join(s.data, "connections.json.key"), "kept-key\n");

    const r = s.run();
    expect(r.status).toBe(0);
    expect(s.env()).not.toContain("someone-elses");
    expect(s.settings()).toEqual(["RELEASE_CHANNEL=container"]);
  });

  it("says so when it cannot tell which secret the data was written under", () => {
    const s = sandbox();
    writeFileSync(join(s.data, "connections.json"), "[]");

    const r = s.run();
    expect(r.status).toBe(0);
    expect(r.out).toContain("There is no key file");
    expect(s.env()).not.toContain("SESSION_SECRET=");
  });
});

describe("install.sh where an earlier version already did the damage", () => {
  it("points at the secret in the env file that overrides the kept key", () => {
    const s = sandbox();
    writeFileSync(join(s.data, "connections.json.key"), "kept-key\n");
    writeFileSync(s.envFile, "SESSION_SECRET=written-by-the-old-script\nUI_PASSWORD=x\n");

    const r = s.run();
    expect(r.status).toBe(0);
    expect(r.out).toContain("remove the SESSION_SECRET line");
    // Reported, not repaired: keys saved since then are under the new secret.
    expect(s.env()).toContain("SESSION_SECRET=written-by-the-old-script");
  });
});
