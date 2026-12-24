import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { keyFileWarning, resolveSecret } from "../server/secret.js";

const fresh = () => mkdtempSync(join(tmpdir(), "eznas-keyfile-"));

describe("EZNAS_KEY_FILE", () => {
  it("wins over SESSION_SECRET and over the key beside the data", () => {
    const dir = fresh();
    const elsewhere = join(fresh(), "eznas-key");
    writeFileSync(elsewhere, "the-key-kept-somewhere-else\n", { mode: 0o600 });
    writeFileSync(join(dir, "k"), "the-key-beside-the-data\n");
    const r = resolveSecret("from-the-environment", join(dir, "k"), elsewhere);
    expect(r).toMatchObject({ secret: "the-key-kept-somewhere-else", source: "keyfile", path: elsewhere });
  });

  it("is an error when it cannot be read — never a reason to make a new key beside the data", () => {
    const dir = fresh();
    expect(() => resolveSecret(undefined, join(dir, "k"), join(dir, "missing"))).toThrow(/cannot be read/);
    expect(existsSync(join(dir, "k"))).toBe(false);
  });

  it("is an error when empty", () => {
    const dir = fresh();
    writeFileSync(join(dir, "empty"), "\n");
    expect(() => resolveSecret(undefined, join(dir, "k"), join(dir, "empty"))).toThrow(/empty/);
  });
});

describe("a key file other accounts can read", () => {
  it("is pointed out", () => {
    const path = join(fresh(), "k");
    writeFileSync(path, "x");
    chmodSync(path, 0o644);
    expect(keyFileWarning(path)).toMatch(/chmod 600/);
    chmodSync(path, 0o600);
    expect(keyFileWarning(path)).toBeNull();
  });
});
