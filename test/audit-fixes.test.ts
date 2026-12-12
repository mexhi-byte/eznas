import { describe, expect, it } from "vitest";
import { contentDisposition, reachedOverHttps, selfServiceWrite } from "../server/http.js";
import { safeArg, safePath } from "../server/nas-exec.js";
import { findCommand } from "../server/search.js";
import { testFailed } from "../server/disk-verdict.js";
import { isNetwork } from "../server/nfs.js";

/**
 * One test per defect the 1.1 audit found, so each stays found.
 */

describe("what is typed into the NAS shell", () => {
  /*
   * The command line goes down a pseudo-terminal to an interactive shell, and
   * the shell's line editor acts on control characters before any quoting is
   * parsed. Ctrl-U erases the line so far; what follows is a new command.
   * A viewer could reach this through the search box.
   */
  it("refuses a search that carries a control character", () => {
    expect(() => findCommand("/mnt/tank", "a\u0015touch /mnt/tank/pwned #")).toThrow(/character/);
    expect(() => findCommand("/mnt/tank", "a\u0003b")).toThrow(/character/);
    expect(() => findCommand("/mnt/tank", "a\u001b[Ab")).toThrow(/character/);
  });
  it("refuses a search root that carries one", () =>
    expect(() => findCommand("/mnt/tank\u0015x", "report")).toThrow(/character/));
  it("refuses every C0 and C1 control and DEL in a path", () => {
    for (const c of ["\u0000", "\t", "\n", "\r", "\u0003", "\u0004", "\u0015", "\u001a", "\u007f", "\u0085"]) {
      expect(() => safePath(`/mnt/tank/a${c}b`)).toThrow(/character/);
    }
  });
  it("still takes ordinary names, quotes, accents and other alphabets", () => {
    expect(safeArg("it's Ana's «photos» — 2024 ëç 写真 фото")).toContain("写真");
    expect(findCommand("/mnt/tank", "it's")).toContain(`'*it'\\''s*'`);
  });
});

describe("contentDisposition", () => {
  it("is always a legal header, whatever the file is called", () => {
    for (const name of ["фото.jpg", "報告.pdf", "naïve — draft.txt", 'a"b\\c.txt', "plain.txt"]) {
      // eslint-disable-next-line no-control-regex
      expect(contentDisposition("inline", name)).toMatch(/^[\x20-\x7e]+$/);
    }
  });
  it("carries the real name for browsers that read filename*", () =>
    expect(contentDisposition("attachment", "фото.jpg")).toBe(
      `attachment; filename="____.jpg"; filename*=UTF-8''%D1%84%D0%BE%D1%82%D0%BE.jpg`,
    ));
});

describe("selfServiceWrite", () => {
  it("lets an account change its own password and second factor", () => {
    expect(selfServiceWrite("/api/accounts/me-1", "PUT", "me-1")).toBe(true);
    expect(selfServiceWrite("/api/mfa/enable", "POST", "me-1")).toBe(true);
  });
  it("lets it touch nobody else and nothing else", () => {
    expect(selfServiceWrite("/api/accounts/other", "PUT", "me-1")).toBe(false);
    expect(selfServiceWrite("/api/accounts/me-1", "DELETE", "me-1")).toBe(false);
    expect(selfServiceWrite("/api/accounts", "POST", "me-1")).toBe(false);
    expect(selfServiceWrite("/api/settings", "PUT", "me-1")).toBe(false);
    expect(selfServiceWrite("/api/mfa/enable/../../pools", "POST", "me-1")).toBe(false);
  });
});

describe("reachedOverHttps", () => {
  it("believes the proxy only when told a proxy is there", () => {
    expect(reachedOverHttps({ "x-forwarded-proto": "https" }, true)).toBe(true);
    expect(reachedOverHttps({ "x-forwarded-proto": "https" }, false)).toBe(false);
    expect(reachedOverHttps({ "x-forwarded-proto": "http" }, true)).toBe(false);
  });
});

describe("testFailed", () => {
  it("does not read 'Completed: read failure' as a pass", () => {
    expect(testFailed("Completed: read failure")).toBe(true);
    expect(testFailed("Completed: electrical failure")).toBe(true);
    expect(testFailed("FAILED")).toBe(true);
  });
  it("passes a clean test", () => {
    expect(testFailed("Completed without error")).toBe(false);
    expect(testFailed("SUCCESS")).toBe(false);
  });
  it("does not blame the drive for a test the host cut short", () => {
    expect(testFailed("Aborted by host")).toBe(false);
    expect(testFailed("Interrupted (host reset)")).toBe(false);
    expect(testFailed("Self-test routine in progress")).toBe(false);
  });
});

describe("isNetwork", () => {
  it("refuses a prefix of zero, which is every machine there is", () => {
    expect(isNetwork("0.0.0.0/0")).toBe(false);
    expect(isNetwork("::/0")).toBe(false);
    expect(isNetwork("192.168.1.0/24")).toBe(true);
  });
});
