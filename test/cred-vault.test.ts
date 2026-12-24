import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as vault from "../server/vault.js";

const SECRET = "a-secret-long-enough-to-be-one";
// Cheap enough for a test; the real cost is checked for separately.
const FAST = { N: 1 << 12, r: 8, p: 1 };

describe("the envelope a credential is kept in", () => {
  it("opens what it sealed", () => {
    const blob = vault.seal("1-abcdef", SECRET, "conn:a:apiKey");
    expect(blob.startsWith("v2s.")).toBe(true);
    expect(vault.open(blob, SECRET, "conn:a:apiKey")).toBe("1-abcdef");
  });

  it("never produces the same bytes twice for the same value", () => {
    const one = vault.seal("same", SECRET, "conn:a:apiKey");
    const two = vault.seal("same", SECRET, "conn:a:apiKey");
    expect(one).not.toBe(two);
    // Different salt and different nonce, not merely different ciphertext.
    expect(one.split(".")[2]).not.toBe(two.split(".")[2]);
    expect(one.split(".")[3]).not.toBe(two.split(".")[3]);
    expect(Buffer.from(one.split(".")[3], "base64url").length).toBe(12);
  });

  it("does not contain what it protects", () => {
    expect(vault.seal("hunter2-hunter2", SECRET, "conn:a:sudo")).not.toContain("hunter2");
  });

  it("refuses the wrong secret", () => {
    const blob = vault.seal("x", SECRET, "conn:a:apiKey");
    expect(() => vault.open(blob, "another-secret-entirely")).toThrow();
  });

  it("refuses a blob moved to another server's record", () => {
    const blob = vault.seal("x", SECRET, "conn:a:apiKey");
    expect(() => vault.open(blob, SECRET, "conn:b:apiKey")).toThrow(/different record/);
  });

  it("refuses a blob moved from the password field to the key field", () => {
    const blob = vault.seal("x", SECRET, "conn:a:sudo");
    expect(() => vault.open(blob, SECRET, "conn:a:apiKey")).toThrow(/different record/);
  });

  it("refuses a blob whose stated context was edited to match", () => {
    const parts = vault.seal("x", SECRET, "conn:a:apiKey").split(".");
    parts[1] = Buffer.from("conn:b:apiKey").toString("base64url");
    // The label now says "b", so the label check passes — and authentication fails.
    expect(() => vault.open(parts.join("."), SECRET, "conn:b:apiKey")).toThrow();
  });

  it("refuses a single flipped bit anywhere in the ciphertext", () => {
    const parts = vault.seal("a value long enough to flip a bit in", SECRET, "conn:a:apiKey").split(".");
    const data = Buffer.from(parts[5], "base64url");
    data[3] ^= 1;
    parts[5] = data.toString("base64url");
    expect(() => vault.open(parts.join("."), SECRET)).toThrow();
  });

  it("refuses a blob relabelled from one key kind to the other", () => {
    const blob = vault.seal("x", SECRET, "conn:a:apiKey", "s").replace(/^v2s\./, "v2k.");
    expect(() => vault.open(blob, SECRET)).toThrow();
  });

  it("uses a different key for a different purpose", () => {
    // Same secret, same salt would still give different keys; shown here by a
    // context swap across purposes failing even without the label check.
    const parts = vault.seal("x", SECRET, "conn:a:apiKey").split(".");
    parts[1] = Buffer.from("smtp:password").toString("base64url");
    expect(() => vault.open(parts.join("."), SECRET)).toThrow();
  });
});

describe("a data key wrapped under a passphrase", () => {
  const key = randomBytes(32);

  it("comes back with the right passphrase", () => {
    const file = vault.wrapKey(key, "correct horse battery staple", FAST);
    expect(vault.unwrapKey(file, "correct horse battery staple").equals(key)).toBe(true);
  });

  it("does not come back with the wrong one", () => {
    const file = vault.wrapKey(key, "correct horse battery staple", FAST);
    expect(() => vault.unwrapKey(file, "correct horse battery stapler")).toThrow(/not the one/);
  });

  it("stores neither the passphrase nor the key", () => {
    const text = JSON.stringify(vault.wrapKey(key, "correct horse battery staple", FAST));
    expect(text).not.toContain("correct horse");
    expect(text).not.toContain(key.toString("base64url"));
    expect(text).not.toContain(key.toString("hex"));
  });

  it("asks for real work by default", () => {
    expect(vault.DEFAULT_COST.N).toBeGreaterThanOrEqual(1 << 17);
  });

  it("refuses a lock file that asks for absurd key-stretching", () => {
    const file = vault.wrapKey(key, "correct horse battery staple", FAST);
    file.kdf.N = 1 << 28;
    expect(() => vault.unwrapKey(file, "correct horse battery staple")).toThrow(/will not do/);
  });
});

describe("keeping secrets out of text that leaves the server", () => {
  it("removes a secret it is told about", () => {
    expect(vault.redact("login failed for key 7-abcDEF123", ["7-abcDEF123"])).toBe("login failed for key [hidden]");
  });

  it("removes anything shaped like a TrueNAS key even when not told", () => {
    const key = `12-${"aB3".repeat(22)}`;
    expect(vault.redact(`auth.login_with_api_key(["${key}"]) failed`, [])).not.toContain(key);
  });

  it("leaves ordinary text alone", () => {
    expect(vault.redact("the NAS took too long to answer", ["", null, undefined])).toBe(
      "the NAS took too long to answer",
    );
  });
});

describe("secrets that must not be used", () => {
  it("names the placeholder from .env.example", () => {
    expect(vault.weakSecret(vault.PLACEHOLDER_SECRET)).toMatch(/placeholder/);
  });
  it("names a secret too short to be one", () => {
    expect(vault.weakSecret("changeme")).toMatch(/at least 16/);
  });
  it("accepts a real one", () => {
    expect(vault.weakSecret(randomBytes(32).toString("hex"))).toBeNull();
  });
});
