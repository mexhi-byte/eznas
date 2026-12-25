import { describe, expect, it } from "vitest";
import { binForFolder, binHolding, datasetRootOf, deleteTarget, olderBinFolders } from "../server/recycle-bin.js";
import { restoreTarget } from "../server/restore-target.js";

/**
 * Whose bin a deleted thing goes into.
 *
 * Every dataset is a filesystem of its own. A bin anywhere but on the item's
 * own dataset turns "delete" from a rename into a copy of every byte, and the
 * command runner gives up after thirty seconds.
 */

const mounts = ["/mnt/tank", "/mnt/tank/media", "/mnt/tank/media/films", "/mnt/tank/family", "/mnt/fast"];

describe("the dataset a path sits on", () => {
  it("is the deepest dataset that contains it", () => {
    expect(datasetRootOf("/mnt/tank/notes.txt", mounts)).toBe("/mnt/tank");
    expect(datasetRootOf("/mnt/tank/media/music/a.flac", mounts)).toBe("/mnt/tank/media");
    expect(datasetRootOf("/mnt/tank/media/films/x.mkv", mounts)).toBe("/mnt/tank/media/films");
    expect(datasetRootOf("/mnt/tank/media/films", mounts)).toBe("/mnt/tank/media/films");
  });

  it("is not fooled by a folder whose name starts like a dataset's", () => {
    expect(datasetRootOf("/mnt/tank/media-old/x", mounts)).toBe("/mnt/tank");
    expect(datasetRootOf("/mnt/tank/familyphotos", mounts)).toBe("/mnt/tank");
  });

  it("falls back to the pool root when the NAS could not list its datasets", () => {
    expect(datasetRootOf("/mnt/tank/media/films/x.mkv", [])).toBe("/mnt/tank");
    expect(datasetRootOf("/mnt/elsewhere/a/b", mounts)).toBe("/mnt/elsewhere");
  });

  it("has no answer above a pool", () => {
    expect(datasetRootOf("/mnt", mounts)).toBeNull();
    expect(datasetRootOf("/etc/passwd", mounts)).toBeNull();
  });

  it("ignores mountpoints that are not paths under /mnt", () => {
    const odd = [...mounts, "legacy", "none", "/", "/mnt/tank/.recycle/x"] as string[];
    expect(datasetRootOf("/mnt/tank/.recycle/x/y", odd)).toBe("/mnt/tank");
    expect(datasetRootOf("/mnt/tank/a", odd)).toBe("/mnt/tank");
  });
});

describe("deleting", () => {
  it("moves within the item's own dataset, mirroring where it was", () => {
    expect(deleteTarget("/mnt/tank/media/music/a.flac", mounts)).toEqual({
      bin: "/mnt/tank/media/.recycle",
      to: "/mnt/tank/media/.recycle/music/a.flac",
    });
    expect(deleteTarget("/mnt/tank/media/films/x.mkv", mounts).to).toBe("/mnt/tank/media/films/.recycle/x.mkv");
    expect(deleteTarget("/mnt/tank/notes.txt", mounts).to).toBe("/mnt/tank/.recycle/notes.txt");
  });

  it("never crosses a dataset boundary", () => {
    for (const from of ["/mnt/tank/a", "/mnt/tank/media/b/c", "/mnt/tank/media/films/d", "/mnt/fast/e/f/g"]) {
      const { to } = deleteTarget(from, mounts);
      expect(datasetRootOf(to, mounts)).toBe(datasetRootOf(from, mounts));
    }
  });

  it("can be undone: restoring from the bin gives back the original path", () => {
    for (const from of ["/mnt/tank/media/music/a.flac", "/mnt/tank/media/films/x.mkv", "/mnt/tank/notes.txt"]) {
      const { bin, to } = deleteTarget(from, mounts);
      expect(binHolding(to)).toBe(bin);
      expect(restoreTarget({ from: to, bin }).path).toBe(from);
    }
  });

  it("refuses a pool root, and anything already binned", () => {
    expect(() => deleteTarget("/mnt/tank", mounts)).toThrow(/pool root/);
    expect(() => deleteTarget("/mnt", mounts)).toThrow(/pool root/);
    expect(() => deleteTarget("/mnt/tank/media/.recycle/music/a.flac", mounts)).toThrow(/already in the bin/);
    expect(() => deleteTarget("/mnt/tank/media/.recycle", mounts)).toThrow(/already in the bin/);
  });

  it("refuses a dataset's own mountpoint, which is not a folder", () => {
    expect(() => deleteTarget("/mnt/tank/media", mounts)).toThrow(/dataset, not a folder/);
    expect(() => deleteTarget("/mnt/tank/media/films/", mounts)).toThrow(/dataset, not a folder/);
  });

  it("refuses a folder with a dataset mounted inside it", () => {
    const nested = [...mounts, "/mnt/tank/projects/2026/renders"];
    expect(() => deleteTarget("/mnt/tank/projects", nested)).toThrow("/mnt/tank/projects/2026/renders");
    expect(() => deleteTarget("/mnt/tank/projects/2026", nested)).toThrow(/contains the dataset/);
    // Its neighbours are ordinary folders.
    expect(deleteTarget("/mnt/tank/projects/2025", nested).to).toBe("/mnt/tank/.recycle/projects/2025");
  });

  it("still works, at the pool root, when the datasets are unknown", () => {
    expect(deleteTarget("/mnt/tank/media/music/a.flac", []).to).toBe("/mnt/tank/.recycle/media/music/a.flac");
  });
});

describe("the bin shown for a folder", () => {
  it("is the one on that folder's dataset", () => {
    expect(binForFolder("/mnt/tank", mounts)).toBe("/mnt/tank/.recycle");
    expect(binForFolder("/mnt/tank/media/music", mounts)).toBe("/mnt/tank/media/.recycle");
    expect(binForFolder("/mnt/tank/media", mounts)).toBe("/mnt/tank/media/.recycle");
    expect(binForFolder("/mnt", mounts)).toBeNull();
  });

  it("is the bin itself when the folder is one, or is inside one", () => {
    expect(binForFolder("/mnt/tank/media/.recycle", mounts)).toBe("/mnt/tank/media/.recycle");
    expect(binForFolder("/mnt/tank/.recycle/media/music", mounts)).toBe("/mnt/tank/.recycle");
  });
});

describe("what an earlier version binned at the pool root", () => {
  it("is found for the dataset it came from, nearest first", () => {
    expect(olderBinFolders("/mnt/tank/media/films/.recycle", mounts)).toEqual([
      "/mnt/tank/media/.recycle/films",
      "/mnt/tank/.recycle/media/films",
    ]);
    expect(olderBinFolders("/mnt/tank/media/.recycle", mounts)).toEqual(["/mnt/tank/.recycle/media"]);
  });

  it("is nothing for the pool's own bin, which is where it already was", () => {
    expect(olderBinFolders("/mnt/tank/.recycle", mounts)).toEqual([]);
  });

  it("is always inside a bin, because these folders get emptied", () => {
    for (const bin of ["/mnt/tank/media/.recycle", "/mnt/tank/media/films/.recycle", "/mnt/fast/.recycle"]) {
      for (const folder of olderBinFolders(bin, mounts)) expect(binHolding(folder)).not.toBeNull();
    }
  });

  it("restores to where the item originally was", () => {
    const from = "/mnt/tank/.recycle/media/music/a.flac";
    expect(restoreTarget({ from, bin: binHolding(from)! }).path).toBe("/mnt/tank/media/music/a.flac");
  });
});

describe("recognising a bin from a path", () => {
  it("takes the outermost one", () => {
    expect(binHolding("/mnt/tank/.recycle")).toBe("/mnt/tank/.recycle");
    expect(binHolding("/mnt/tank/a/.recycle/b/c")).toBe("/mnt/tank/a/.recycle");
  });

  it("is not fooled by lookalikes or by paths outside a pool", () => {
    expect(binHolding("/mnt/tank/.recycled/x")).toBeNull();
    expect(binHolding("/mnt/tank/my.recycle/x")).toBeNull();
    expect(binHolding("/mnt/.recycle")).toBeNull();
    expect(binHolding("/tmp/pool/.recycle/x")).toBeNull();
  });
});
