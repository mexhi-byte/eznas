import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * Notification targets at rest.
 *
 * A Discord webhook address, a Telegram bot token and an ntfy topic are each
 * a credential, and each sat in settings.json as plain text beside API keys
 * that were encrypted.
 */

const dir = mkdtempSync(join(tmpdir(), "eznas-hooks-"));
Object.assign(process.env, { DATA_DIR: dir, SESSION_SECRET: "webhooks-at-rest-secret-webhooks" });
const file = join(dir, "settings.json");

const settings = await import("../server/settings.js");

const hooks = [
  { id: "d", kind: "discord", url: "https://discord.com/api/webhooks/1/SECRET-PATH", enabled: true, level: "warning" },
  { id: "t", kind: "telegram", url: "", botToken: "123456:BOT-TOKEN", chatId: "42", enabled: true, level: "warning" },
  { id: "n", kind: "ntfy", url: "https://ntfy.sh", topic: "my-private-topic", enabled: true, level: "warning" },
];

describe("notification targets in settings.json", () => {
  it("are sealed by the first load of a file an older build wrote in the clear", () => {
    writeFileSync(file, JSON.stringify({ notify: { webhooks: hooks } }));
    settings.load();
    const disk = readFileSync(file, "utf8");
    expect(disk).not.toMatch(/SECRET-PATH|BOT-TOKEN|my-private-topic/);
    expect(JSON.parse(disk).notify.webhooks[0].url).toMatch(/^enc:/);
    // Not a secret, and useful to somebody reading the file.
    expect(JSON.parse(disk).notify.webhooks[1].chatId).toBe("42");
  });

  it("read back as they were", () => {
    settings.load();
    const mem = settings.get().notify.webhooks;
    expect(mem[0].url).toBe(hooks[0].url);
    expect(mem[1].botToken).toBe("123456:BOT-TOKEN");
    expect(mem[2].topic).toBe("my-private-topic");
  });

  it("are not destroyed by a save when they cannot be opened", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const disk = JSON.parse(readFileSync(file, "utf8"));
    const original = disk.notify.webhooks[0].url as string;
    // Sealed under a key this console does not have.
    disk.notify.webhooks[0].url = `enc:${original.slice(4).replace(/^.{4}/, "AAAA")}`;
    const broken = disk.notify.webhooks[0].url as string;
    writeFileSync(file, JSON.stringify(disk));
    settings.load();
    expect(settings.get().notify.webhooks[0].url).toBe("");
    settings.patch({ theme: "midnight" } as never);
    expect(JSON.parse(readFileSync(file, "utf8")).notify.webhooks[0].url).toBe(broken);
    vi.restoreAllMocks();
  });
});
