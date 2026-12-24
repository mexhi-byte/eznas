import { describe, expect, it } from "vitest";
import { handleShareRoutes } from "../server/routes/shares.js";
import { guardRecursive } from "../server/acl.js";
import { isHost, isNetwork, isWideNetwork, nfsPayload } from "../server/nfs.js";
import { ctxFor, fakeNas, type Answer } from "./nasroutes-harness.js";

const posix = { acltype: "POSIX1E", uid: 0, gid: 0, trivial: true, acl: [] };
const base = { name: "media", path: "/mnt/tank/media" };
const grant = [{ kind: "user", id: 3000, level: "write" }];

const post = (body: unknown, answers: Record<string, Answer> = {}) => {
  const nas = fakeNas({
    "sharing.smb.query": [],
    "sharing.smb.create": (p: unknown[]) => ({ id: 5, ro: (p[0] as { ro: boolean }).ro }),
    "sharing.smb.delete": true,
    "service.query": [{ state: "RUNNING" }],
    "filesystem.getacl": posix,
    "filesystem.setacl": 42,
    ...answers,
  });
  const { ctx, res } = ctxFor(nas, "POST", "/api/shares/smb", body);
  return { nas, res, done: handleShareRoutes(ctx) };
};

describe("creating an SMB share", () => {
  it("creates nothing when the name is taken", async () => {
    const { nas, done } = post(base, { "sharing.smb.query": [{ name: "Media" }] });
    await expect(done).rejects.toThrow(/already a share/i);
    expect(nas.methods()).not.toContain("sharing.smb.create");
  });

  it("creates nothing when the folder has the other kind of ACL", async () => {
    const { nas, done } = post({ ...base, access: grant }, { "filesystem.getacl": { ...posix, acltype: "NFS4" } });
    await expect(done).rejects.toThrow(/NFS4/);
    expect(nas.methods()).not.toContain("sharing.smb.create");
  });

  it("creates nothing for a grant that names nobody", async () => {
    const { nas, done } = post({ ...base, access: [{ kind: "user", id: "x", level: "write" }] });
    await expect(done).rejects.toThrow(/valid id/i);
    expect(nas.methods()).not.toContain("sharing.smb.create");
  });

  it("refuses a read-only Time Machine share", async () => {
    const { nas, done } = post({ ...base, readOnly: true, timeMachine: true });
    await expect(done).rejects.toThrow(/Time Machine/);
    expect(nas.methods()).not.toContain("sharing.smb.create");
  });

  it("takes the share back out when a later step fails", async () => {
    const { nas, done } = post(
      { ...base, access: grant },
      {
        "filesystem.setacl": () => {
          throw new Error("setacl refused.");
        },
      },
    );
    await expect(done).rejects.toThrow(/setacl refused\. The share was not created\./);
    const m = nas.methods();
    expect(m.indexOf("sharing.smb.delete")).toBeGreaterThan(m.indexOf("sharing.smb.create"));
  });

  it("takes it back out when the NAS will not make it read-only", async () => {
    const { nas, done } = post({ ...base, readOnly: true }, { "sharing.smb.create": { id: 5, ro: false } });
    await expect(done).rejects.toThrow(/read-only/);
    expect(nas.methods()).toContain("sharing.smb.delete");
  });

  it("says how many were given access", async () => {
    const none = post(base);
    await none.done;
    expect(none.res.out.body).toMatchObject({ accessGranted: 0, permissionsJobId: null });
    const one = post({ ...base, access: grant });
    await one.done;
    expect(one.res.out.body).toMatchObject({ accessGranted: 1, permissionsJobId: 42 });
  });

  it("will not rewrite everything inside without the path typed back", async () => {
    const { nas, done } = post({ ...base, access: grant, recursive: true });
    await expect(done).rejects.toThrow(/confirmRecursive/);
    expect(nas.methods()).not.toContain("sharing.smb.create");
    const ok = post({ ...base, access: grant, recursive: true, confirmRecursive: "/mnt/tank/media" });
    await ok.done;
    expect(ok.nas.methods()).toContain("filesystem.setacl");
  });
});

describe("editing an SMB share", () => {
  const put = (body: unknown, existing: Record<string, unknown>) => {
    const nas = fakeNas({ "sharing.smb.query": [existing], "sharing.smb.update": { id: 1 } });
    const { ctx } = ctxFor(nas, "PUT", "/api/shares/smb/1", body);
    return { nas, done: handleShareRoutes(ctx) };
  };
  const patchOf = (nas: ReturnType<typeof fakeNas>) =>
    nas.calls.find((c) => c.method === "sharing.smb.update")?.params[1] as Record<string, unknown>;

  it("clears the note when it is sent empty", async () => {
    const { nas, done } = put({ comment: "" }, { purpose: "DEFAULT_SHARE", ro: false });
    await done;
    expect(patchOf(nas)).toEqual({ comment: "" });
  });

  it("will not turn a Time Machine share into a plain one to make it read-only", async () => {
    const { nas, done } = put({ readOnly: true }, { purpose: "TIMEMACHINE_SHARE", ro: false });
    await expect(done).rejects.toThrow(/Time Machine/);
    expect(nas.methods()).not.toContain("sharing.smb.update");
  });

  it("leaves the preset alone when read-only did not change", async () => {
    const { nas, done } = put({ readOnly: false, enabled: true }, { purpose: "TIMEMACHINE_SHARE", ro: false });
    await done;
    expect(patchOf(nas)).toEqual({ enabled: true });
  });

  it("drops only the default preset for read-only", async () => {
    const { nas, done } = put({ readOnly: true }, { purpose: "DEFAULT_SHARE", ro: false });
    await done;
    expect(patchOf(nas)).toEqual({ ro: true, purpose: "NO_PRESET" });
  });
});

describe("guardRecursive", () => {
  it("lets a non-recursive change through untouched", () => {
    expect(() => guardRecursive({}, "/mnt/tank")).not.toThrow();
  });
  it("wants the path typed back", () => {
    expect(() => guardRecursive({ recursive: true }, "/mnt/tank/a")).toThrow(/confirmRecursive/);
    expect(() => guardRecursive({ recursive: true, confirmRecursive: "/mnt/tank/b" }, "/mnt/tank/a")).toThrow();
    expect(() => guardRecursive({ recursive: true, confirmRecursive: "/mnt/tank/a" }, "/mnt/tank/a")).not.toThrow();
  });
  it("wants a second yes for the top of a pool", () => {
    const b = { recursive: true, confirmRecursive: "/mnt/tank" };
    expect(() => guardRecursive(b, "/mnt/tank")).toThrow(/top of a pool/);
    expect(() => guardRecursive({ ...b, allowPoolRoot: true }, "/mnt/tank")).not.toThrow();
  });
});

describe("NFS machines", () => {
  const input = { path: "/mnt/tank/a", networks: [], hosts: [], readOnly: false, comment: "", maproot: false };

  it("does not take a mistyped address for a hostname", () => {
    expect(isHost("192.168.1.256")).toBe(false);
    expect(isHost("192.168.1")).toBe(false);
    expect(isHost("192.168.1.25")).toBe(true);
    expect(isHost("nas-2.lan")).toBe(true);
  });

  it("knows a network that is most of everything", () => {
    for (const n of ["0.0.0.0/1", "128.0.0.0/1", "0.0.0.0/8", "64.0.0.0/2", "::/1", "2000::/3"]) {
      expect(isNetwork(n)).toBe(true);
      expect(isWideNetwork(n)).toBe(true);
    }
    for (const n of ["10.0.0.0/8", "192.168.1.0/24", "fd00::/64"]) expect(isWideNetwork(n)).toBe(false);
  });

  it("refuses one unless it is asked for by name", () => {
    expect(() => nfsPayload({ ...input, networks: ["0.0.0.0/1"] })).toThrow(/most of the addresses/);
    expect(nfsPayload({ ...input, networks: ["0.0.0.0/1"], allowWide: true }).networks).toEqual(["0.0.0.0/1"]);
  });
});
