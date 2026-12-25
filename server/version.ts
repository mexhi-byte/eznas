import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * What this build calls itself.
 *
 * Its own module rather than a constant in index.ts, because index.ts imports
 * monitors.ts and monitors.ts needs this to know whether a published release
 * is newer than what is running. Importing back the other way would be a cycle
 * into the module that starts the server.
 *
 * Read from package.json rather than written out twice: a version kept in step
 * by hand is a version that eventually lies, and the updater compares this
 * against the tags published on GitHub.
 */
// Found from where this file is, not from the working directory: started from
// any other folder the console died at once looking for ./package.json. One
// level up when run from source, two from dist/server.
const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_PATH =
  [join(HERE, "..", "package.json"), join(HERE, "..", "..", "package.json")].find((p) => existsSync(p)) ??
  join(process.cwd(), "package.json");
const PKG = JSON.parse(readFileSync(PKG_PATH, "utf8")) as {
  version: string;
  name: string;
};

export const VERSION = PKG.version;
// "source" is a checkout somebody built and started by hand. It used to say
// "demo", which the sidebar then showed on a console managing a real NAS.
export const CHANNEL = process.env.RELEASE_CHANNEL ?? "source";
