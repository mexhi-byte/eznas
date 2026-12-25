import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "eznas-weak-"));
Object.assign(process.env, { DATA_DIR: dir, SESSION_SECRET: "generate-with-openssl-rand-hex-32" });
delete process.env.DATA_FILE;
delete process.env.EZNAS_KEY_FILE;
vi.spyOn(console, "log").mockImplementation(() => {});
vi.spyOn(console, "error").mockImplementation(() => {});

const store = await import("../server/store.js");

describe("a new console given a secret everybody has", () => {
  it("does not start with the placeholder from .env.example", () => {
    expect(() => store.init()).toThrow(/placeholder/);
  });
  it("does not start with one too short to be a secret", () => {
    process.env.SESSION_SECRET = "changeme";
    expect(() => store.init()).toThrow(/at least 16/);
  });
  it("starts once it is given a real one", () => {
    process.env.SESSION_SECRET = "a-real-secret-of-decent-length";
    expect(() => store.init()).not.toThrow();
    expect(store.keyProblem()).toBeNull();
  });
});
