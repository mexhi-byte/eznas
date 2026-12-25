import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
  /** What the stand-in `docker inspect` says /data is mounted from. Implies a running container. */
  mount?: string;
  /** The environment of the container that is "running" before the script. */
  env?: string[];
  /** A container called eznas exists before the script runs. */
  running?: boolean;
  /** Its `com.docker.compose.project` label: set by TrueNAS for a Custom App. */
  project?: string;
  /** The host port it publishes 8080 on. */
  port?: string;
  /** What the new container prints: the console's own first-run notice goes here. */
  logs?: string;
  /** The console never answers on its port. */
  neverReady?: boolean;
  /** `docker run` fails, as it does when the port is taken. */
  runFails?: boolean;
  /** What GitHub says the newest release is, e.g. "v1.2.0". */
  latest?: string;
  /** The digest file that release published. */
  digest?: string;
}

const NOTICE = (password: string) =>
  ["", "      username:  admin", `      password:  ${password}`, "", "  Sign in and change it."].join("\n");

function sandbox(fake: Fake = {}) {
  const root = mkdtempSync(join(tmpdir(), "eznas-install-"));
  const bin = join(root, "bin");
  const base = join(root, "eznas");
  const state = join(root, "state");
  mkdirSync(bin);
  mkdirSync(state);
  mkdirSync(join(base, "data"), { recursive: true });

  const calls = join(root, "docker-calls");
  const curls = join(root, "curl-calls");
  writeFileSync(join(root, "mount"), fake.mount ?? "");
  writeFileSync(join(root, "env"), (fake.env ?? []).map((l) => `${l}\n`).join(""));
  writeFileSync(join(root, "project"), fake.project ?? "");
  writeFileSync(join(root, "port"), fake.port ?? "");
  writeFileSync(join(root, "logs"), fake.logs ?? "");
  if (fake.mount || fake.running || fake.project) writeFileSync(join(state, "c-eznas"), "image-old\n");
  if (fake.neverReady) writeFileSync(join(root, "never-ready"), "");
  if (fake.runFails) writeFileSync(join(root, "run-fails"), "");
  if (fake.latest) writeFileSync(join(root, "latest"), `{ "tag_name": "${fake.latest}", "name": "x" }\n`);
  if (fake.digest) writeFileSync(join(root, "digest"), `${fake.digest}\n`);

  // Enough of Docker to get the script from top to bottom, and to notice the
  // order it does things in: containers are files under state/, so a rename,
  // a removal and a start can each be seen afterwards.
  const docker = `#!/bin/sh
printf '%s\\n' "$*" >> "${calls}"
R="${root}"; S="${state}"
for last; do :; done
case "$1" in
  inspect)
    [ -e "$S/c-$last" ] || exit 1
    case "$*" in
      *Mounts*) cat "$R/mount" ;;
      *Config.Env*) cat "$R/env" ;;
      *compose.project*) cat "$R/project" ;;
      *PortBindings*) cat "$R/port" ;;
      *.Image*) cat "$S/c-$last" ;;
      *.Id*) echo id ;;
      *) exit 1 ;;
    esac ;;
  image)
    case "$*" in
      *RepoDigests*) [ -s "$R/digest" ] && echo "ghcr.io/mexhi-byte/eznas@$(cat "$R/digest")" ;;
      *) echo "9.9.9" ;;
    esac ;;
  run) [ -e "$R/run-fails" ] && exit 125; echo "image-new" > "$S/c-eznas" ;;
  rename) mv "$S/c-$2" "$S/c-$3" ;;
  rm) rm -f "$S/c-$last" ;;
  start) [ -e "$S/c-$last" ] || exit 1; echo started > "$S/started-$last" ;;
  logs) cat "$R/logs" ;;
esac
exit 0
`;
  const curl = `#!/bin/sh
printf '%s\\n' "$*" >> "${curls}"
R="${root}"
case "$*" in
  *127.0.0.1*) [ -e "$R/never-ready" ] && exit 7; exit 0 ;;
  *releases/latest*) [ -e "$R/latest" ] && cat "$R/latest"; exit 0 ;;
  *.image.digest*) [ -e "$R/digest" ] || exit 22; cat "$R/digest" ;;
esac
exit 0
`;
  for (const [name, body] of [
    ["docker", docker],
    ["curl", curl],
    // The script insists on root; everything else it asks `id` is not asked here.
    ["id", "#!/bin/sh\necho 0\n"],
  ] as const) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }

  const envFile = join(base, "eznas.env");
  const exec = (args: string[]) => {
    const r = spawnSync("bash", [SCRIPT, ...args], {
      encoding: "utf8",
      // No waiting between the thirty tries when the console "never answers".
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, EZNAS_WAIT_STEP: "0" },
    });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  return {
    root,
    base,
    data: join(base, "data"),
    envFile,
    run: (...args: string[]) => exec(["--dir", base, "--yes", ...args]),
    /** Without --dir or --yes: exactly the arguments given. */
    raw: (...args: string[]) => exec(args),
    env: () => readFileSync(envFile, "utf8"),
    /** Lines that set something, without the comments explaining them. */
    settings: () =>
      readFileSync(envFile, "utf8")
        .split("\n")
        .filter((l) => l && !l.startsWith("#")),
    dockerCalls: () => (existsSync(calls) ? readFileSync(calls, "utf8") : ""),
    /** The `docker run` lines only. */
    runs: () => (existsSync(calls) ? readFileSync(calls, "utf8") : "").split("\n").filter((l) => l.startsWith("run ")),
    has: (container: string) => existsSync(join(state, `c-${container}`)),
    imageOf: (container: string) => readFileSync(join(state, `c-${container}`), "utf8").trim(),
    restarted: (container: string) => existsSync(join(state, `started-${container}`)),
  };
}

describe("install.sh on a machine with nothing installed", () => {
  it("writes a secret and no password, and prints the one the console generated", () => {
    const s = sandbox({ logs: NOTICE("abcd-efgh-jkmn-pqrs-tvwx") });
    const r = s.run();
    expect(r.out).toContain("is running");
    expect(r.status).toBe(0);

    expect(s.env()).toMatch(/^SESSION_SECRET=[0-9a-f]{64}$/m);
    expect(s.env()).toMatch(/^UI_USERNAME=admin$/m);
    // Not in the file, and so not in `docker inspect` either.
    expect(s.env()).not.toMatch(/^UI_PASSWORD=/m);
    expect(s.dockerCalls()).not.toContain("UI_PASSWORD");
    expect(r.out).toContain("Password    abcd-efgh-jkmn-pqrs-tvwx");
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
    const s = sandbox({ running: true });
    writeFileSync(join(s.data, "accounts.json"), "[]");
    writeFileSync(join(s.data, "connections.json"), "[]");
    writeFileSync(join(s.root, "mount"), s.data);
    writeFileSync(join(s.root, "env"), "PUID=1000\nSESSION_SECRET=chosen-by-hand\nTZ=Etc/UTC\n");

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

describe("install.sh and the first password", () => {
  it("keeps the generated password where a re-run can show it, until it has been replaced", () => {
    const s = sandbox({ logs: NOTICE("abcd-efgh-jkmn-pqrs-tvwx") });
    s.run();
    const kept = join(s.base, "first-password");
    expect(readFileSync(kept, "utf8").trim()).toBe("abcd-efgh-jkmn-pqrs-tvwx");
    expect(statSync(kept).mode & 0o077).toBe(0);

    // Not replaced yet: shown again.
    writeFileSync(join(s.data, "accounts.json"), '[{ "username": "admin", "mustChangePassword": true }]');
    expect(s.run().out).toContain("Password    abcd-efgh-jkmn-pqrs-tvwx");
    expect(existsSync(kept)).toBe(true);

    // Replaced: forgotten.
    writeFileSync(join(s.data, "accounts.json"), '[{ "username": "admin" }]');
    const r = s.run();
    expect(r.out).not.toContain("abcd-efgh");
    expect(existsSync(kept)).toBe(false);
  });

  it("shows the password even when the console never answers", () => {
    // The account can exist before the port does. A password that was only
    // going to be printed at the very end would be lost with the container.
    const s = sandbox({ logs: NOTICE("abcd-efgh-jkmn-pqrs-tvwx"), neverReady: true });
    const r = s.run();
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("Password    abcd-efgh-jkmn-pqrs-tvwx");
    expect(s.has("eznas")).toBe(false);
  });

  it("hands a chosen password to the first start only", () => {
    const s = sandbox();
    const r = s.run("--password", "chosen-on-the-command-line");
    expect(r.status).toBe(0);
    expect(s.env()).not.toContain("chosen-on-the-command-line");
    // Not echoed back, and the container left running was started without it.
    expect(r.out).not.toContain("chosen-on-the-command-line");
    const runs = s.runs();
    expect(runs).toHaveLength(2);
    expect(runs[0]).toContain("UI_PASSWORD=chosen-on-the-command-line");
    expect(runs[1]).not.toContain("UI_PASSWORD");
    expect(existsSync(join(s.base, "first-password"))).toBe(false);
  });

  it("takes an old first password out of the env file once the account exists", () => {
    const s = sandbox();
    writeFileSync(join(s.data, "accounts.json"), "[]");
    writeFileSync(
      s.envFile,
      "SESSION_SECRET=kept\nUI_USERNAME=admin\nUI_PASSWORD=left-by-1.1\nRELEASE_CHANNEL=container\n",
    );
    const r = s.run();
    expect(r.status).toBe(0);
    expect(s.settings()).toEqual(["SESSION_SECRET=kept", "UI_USERNAME=admin", "RELEASE_CHANNEL=container"]);
    expect(r.out).not.toContain("left-by-1.1");
  });
});

describe("install.sh updating a console that is running", () => {
  it("sets the old one aside, and removes it only after the new one answers", () => {
    const s = sandbox({ running: true });
    writeFileSync(join(s.data, "accounts.json"), "[]");
    writeFileSync(s.envFile, "SESSION_SECRET=kept\n");
    const r = s.run();
    expect(r.status).toBe(0);
    const calls = s.dockerCalls().split("\n");
    const at = (start: string) => calls.findIndex((l) => l.startsWith(start));
    expect(at("stop eznas")).toBeGreaterThan(-1);
    expect(at("rename eznas eznas-previous")).toBeGreaterThan(at("stop eznas"));
    expect(at("run ")).toBeGreaterThan(at("rename eznas eznas-previous"));
    expect(calls.lastIndexOf("rm -f eznas-previous")).toBeGreaterThan(at("run "));
    expect(s.imageOf("eznas")).toBe("image-new");
    expect(s.has("eznas-previous")).toBe(false);
    // And the image it ran from goes with it.
    expect(s.dockerCalls()).toContain("rmi image-old");
  });

  it("puts the old one back when the new one never answers", () => {
    const s = sandbox({ running: true, neverReady: true });
    writeFileSync(join(s.data, "accounts.json"), "[]");
    writeFileSync(s.envFile, "SESSION_SECRET=kept\n");
    const r = s.run();
    expect(r.status).not.toBe(0);
    expect(s.imageOf("eznas")).toBe("image-old");
    expect(s.restarted("eznas")).toBe(true);
    expect(s.has("eznas-previous")).toBe(false);
    expect(s.dockerCalls()).not.toContain("rmi");
    expect(r.out).toContain("started again");
  });

  it("puts the old one back when Docker refuses to start the new one", () => {
    const s = sandbox({ running: true, runFails: true });
    writeFileSync(join(s.data, "accounts.json"), "[]");
    writeFileSync(s.envFile, "SESSION_SECRET=kept\n");
    const r = s.run();
    expect(r.status).not.toBe(0);
    expect(s.imageOf("eznas")).toBe("image-old");
    expect(s.restarted("eznas")).toBe(true);
  });

  it("stays on the port it was installed on", () => {
    const s = sandbox();
    expect(s.run("--port", "9000").status).toBe(0);
    expect(s.runs().at(-1)).toContain("--publish 9000:8080");
    expect(s.run().status).toBe(0);
    expect(s.runs().at(-1)).toContain("--publish 9000:8080");
  });

  it("takes the port from the running container when it was never written down", () => {
    const s = sandbox({ running: true, port: "8443" });
    writeFileSync(join(s.data, "accounts.json"), "[]");
    writeFileSync(s.envFile, "SESSION_SECRET=kept\n");
    expect(s.run().status).toBe(0);
    expect(s.runs().at(-1)).toContain("--publish 8443:8080");
  });

  it("refuses a console that TrueNAS installed and manages", () => {
    const s = sandbox({ project: "ix-eznas", mount: "/mnt/tank/eznas/data" });
    const r = s.run();
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("installed as a TrueNAS app");
    expect(s.imageOf("eznas")).toBe("image-old");
    expect(s.dockerCalls()).not.toMatch(/^(run|rm|stop|rename) /m);
    expect(existsSync(s.envFile)).toBe(false);
  });
});

describe("install.sh choosing an image", () => {
  it("pulls the newest release by number, and by its published digest", () => {
    const digest = `sha256:${"ab".repeat(32)}`;
    const s = sandbox({ latest: "v1.2.0", digest });
    const r = s.run();
    expect(r.status).toBe(0);
    expect(s.dockerCalls()).toContain(`pull --quiet ghcr.io/mexhi-byte/eznas@${digest}`);
    expect(s.runs().at(-1)).toMatch(new RegExp(`ghcr\\.io/mexhi-byte/eznas@${digest}$`));
  });

  it("pulls by tag, and says so, for a release that published no digest", () => {
    const s = sandbox({ latest: "v1.1.0" });
    const r = s.run();
    expect(r.status).toBe(0);
    expect(s.dockerCalls()).toContain("pull --quiet ghcr.io/mexhi-byte/eznas:1.1.0");
    expect(r.out).toContain("published no digest");
  });

  it("ignores a digest file that is not a digest", () => {
    const s = sandbox({ latest: "v1.2.0", digest: "<html>Not Found</html>" });
    expect(s.run().status).toBe(0);
    expect(s.dockerCalls()).toContain("pull --quiet ghcr.io/mexhi-byte/eznas:1.2.0");
  });

  it("falls back to latest, with a warning, when GitHub cannot be asked", () => {
    const s = sandbox();
    const r = s.run();
    expect(r.status).toBe(0);
    expect(s.dockerCalls()).toContain("pull --quiet ghcr.io/mexhi-byte/eznas:latest");
    expect(r.out).toContain("Could not ask GitHub");
  });
});

describe("install.sh starting the container", () => {
  it("drops every capability the hand-over of /data does not need, and says where it lives", () => {
    const s = sandbox();
    expect(s.run().status).toBe(0);
    const run = s.runs().at(-1) ?? "";
    expect(run).toContain("--cap-drop ALL");
    expect(run).toContain("--security-opt no-new-privileges");
    expect(run).toContain("--read-only");
    expect(run).toContain("--tmpfs /tmp");
    expect(run).toContain(`--env EZNAS_HOST_DIR=${s.base}`);
    expect(run.match(/--cap-add (\S+)/g)?.sort()).toEqual([
      "--cap-add CHOWN",
      "--cap-add DAC_OVERRIDE",
      "--cap-add SETGID",
      "--cap-add SETUID",
    ]);
  });

  it("leaves the mode of a data folder it did not create alone", () => {
    const s = sandbox();
    chmodSync(s.data, 0o750);
    expect(s.run().status).toBe(0);
    expect(statSync(s.data).mode & 0o777).toBe(0o750);
  });
});

describe("install.sh being told something it cannot use", () => {
  it.each(["--pool", "--port", "--dir", "--ref", "--username", "--password"])("says %s needs a value", (flag) => {
    const s = sandbox();
    const r = s.raw("--yes", flag);
    expect(r.status).toBe(1);
    expect(r.out).toContain(`${flag} needs a value`);
    expect(s.dockerCalls()).toBe("");
  });

  it("refuses a port that is not one", () => {
    const s = sandbox();
    expect(s.run("--port", "eighty").out).toContain("--port takes a number");
  });

  it("does not offer to install when asked to uninstall something that is not there", () => {
    const s = sandbox();
    const r = s.raw("--uninstall");
    expect(r.status).toBe(0);
    expect(r.out).toContain("Nothing to remove");
    expect(r.out).not.toContain("Install into");
    expect(r.out).not.toContain("Pools on this machine");
  });

  it("uninstalls without touching the data", () => {
    const s = sandbox({ running: true, mount: "x" });
    writeFileSync(join(s.root, "mount"), s.data);
    writeFileSync(join(s.data, "accounts.json"), "[]");
    const r = s.raw("--uninstall");
    expect(r.status).toBe(0);
    expect(s.has("eznas")).toBe(false);
    expect(existsSync(join(s.data, "accounts.json"))).toBe(true);
    expect(s.dockerCalls()).toContain("rmi image-old");
  });
});

describe("install.sh cut short in transit", () => {
  it("does nothing at all when the download stopped part way", () => {
    // Piped from curl, a script runs as it arrives. Everything is inside
    // functions and the one call is the last line, so any prefix of the file
    // is either a syntax error or a set of definitions nobody called.
    const whole = readFileSync(SCRIPT, "utf8");
    expect(whole.trimEnd().split("\n").at(-1)).toBe('main "$@"');
    const s = sandbox({ running: true });
    for (const fraction of [0.25, 0.5, 0.75, 0.97]) {
      const cut = join(s.root, `cut-${fraction}.sh`);
      writeFileSync(cut, whole.slice(0, Math.floor(whole.length * fraction)));
      spawnSync("bash", [cut, "--dir", s.base, "--yes"], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${join(s.root, "bin")}:${process.env.PATH}` },
      });
    }
    expect(s.dockerCalls()).toBe("");
    expect(existsSync(s.envFile)).toBe(false);
  });
});
