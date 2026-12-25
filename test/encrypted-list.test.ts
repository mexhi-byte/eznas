import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ctxFor, fakeNas } from "./nasroutes-harness";

/**
 * Which folders are encrypted, and which of those are locked.
 *
 * A real TrueNAS 25.04 answers a dataset query that names its properties with
 * those properties and nothing more: no `encrypted` unless "encryption" was
 * asked for, no `locked` unless "keystatus" was as well, and a filter on a
 * field it left out matches nothing. The console asked for too little, so the
 * list of encrypted folders was empty and a locked folder was shown as open.
 */

const dir = mkdtempSync(join(tmpdir(), "eznas-encrypted-"));
process.env.SETTINGS_FILE = join(dir, "settings.json");
process.env.EVENTS_FILE = join(dir, "events.json");
process.env.DATA_DIR = dir;

const { handleSafetyRoutes } = await import("../server/routes/safety.js");
const { handleStorageRoutes } = await import("../server/routes/storage.js");

const held = [
  { id: "tank/docs", name: "tank/docs", pool: "tank", encrypted: false, locked: false, key_format: { value: null } },
  {
    id: "tank/secret",
    name: "tank/secret",
    pool: "tank",
    encrypted: true,
    locked: true,
    key_format: { value: "PASSPHRASE" },
  },
  { id: "tank/open", name: "tank/open", pool: "tank", encrypted: true, locked: false, key_format: { value: "HEX" } },
];

/** The dataset query, answered the way the real NAS answers it. */
const asTheNasDoes = (params: unknown[]) => {
  const [filters, options] = params as [
    Array<[string, string, unknown]> | undefined,
    { extra?: { properties?: string[] } } | undefined,
  ];
  const wanted = options?.extra?.properties;
  const rows = held.map((d) => {
    const row: Record<string, unknown> = { ...d };
    if (wanted && !wanted.includes("encryption")) delete row.encrypted;
    if (wanted && !(wanted.includes("encryption") && wanted.includes("keystatus"))) delete row.locked;
    if (wanted && !wanted.includes("keyformat")) delete row.key_format;
    return row;
  });
  return rows.filter((r) => (filters ?? []).every(([k, op, v]) => (op === "!=" ? r[k] !== v : r[k] === v)));
};

describe("encrypted folders, as a real NAS reports them", () => {
  it("lists them on Backups & checks, locked and not", async () => {
    const nas = fakeNas({ "pool.dataset.query": asTheNasDoes });
    const { ctx, res } = ctxFor(nas, "GET", "/api/safety");
    await handleSafetyRoutes(ctx as never);
    const { encrypted } = res.out.body as { encrypted: Array<{ id: string; locked: boolean; keyFormat: string }> };
    expect(encrypted).toEqual([
      { id: "tank/secret", name: "tank/secret", locked: true, keyFormat: "PASSPHRASE" },
      { id: "tank/open", name: "tank/open", locked: false, keyFormat: "HEX" },
    ]);
  });

  it("says which folders are locked in the folder list", async () => {
    const nas = fakeNas({ "pool.dataset.query": asTheNasDoes });
    const { ctx, res } = ctxFor(nas, "GET", "/api/datasets");
    await handleStorageRoutes(ctx as never);
    const rows = res.out.body as unknown as Array<{ id: string; encrypted: boolean; locked: boolean }>;
    expect(rows.map((r) => [r.id, r.encrypted, r.locked])).toEqual([
      ["tank/docs", false, false],
      ["tank/secret", true, true],
      ["tank/open", true, false],
    ]);
  });
});
