import { describe, expect, it } from "vitest";

/*
 * web/api.ts reads localStorage at module scope, so one has to exist before
 * it is imported. The helpers under test need nothing else of a browser.
 */
(globalThis as Record<string, unknown>).localStorage = {
  getItem: () => null,
  setItem: () => undefined,
  removeItem: () => undefined,
};

const { ApiError, loadFailureFor, looksOffline } = await import("../web/api.js");

describe("whether a failed request means the NAS is not there", () => {
  it("takes the console's 502 as the NAS being unreachable", () => {
    expect(looksOffline(new ApiError("the NAS is not reachable", 502))).toBe(true);
  });

  it("recognises a dropped socket, which the console sends as a 400", () => {
    expect(looksOffline(new ApiError("not connected to the NAS", 400))).toBe(true);
    expect(looksOffline(new ApiError("the NAS stopped answering", 400))).toBe(true);
  });

  it("counts a request that never reached the console", () => {
    expect(looksOffline(new TypeError("Failed to fetch"))).toBe(true);
  });

  it("does not blame the NAS for what it declined", () => {
    expect(looksOffline(new ApiError("pool not found", 400))).toBe(false);
    expect(looksOffline(new ApiError("Viewers cannot change anything.", 403))).toBe(false);
    expect(looksOffline(new ApiError("Not signed in.", 401))).toBe(false);
  });

  it("does not call a console with no server an unreachable NAS", () => {
    expect(looksOffline(new ApiError("No TrueNAS server is configured yet.", 502))).toBe(false);
  });
});

describe("what the error banner makes of a sentence", () => {
  const gone = { message: "the NAS is not reachable", offline: true, stale: false };

  it("offers the offline state for a resource with nothing to show", () => {
    expect(loadFailureFor([gone], "the NAS is not reachable", false)).toEqual({ offline: true });
  });

  it("leaves a sentence that is no resource's failure alone", () => {
    expect(loadFailureFor([gone], "That name is taken.", false)).toBeNull();
    expect(loadFailureFor([], "the NAS is not reachable", true)).toBeNull();
  });

  it("leaves anything that is not a plain sentence alone", () => {
    expect(loadFailureFor([gone], ["the NAS is not reachable"], false)).toBeNull();
    expect(loadFailureFor([gone], null, false)).toBeNull();
  });

  it("keeps stale data on screen under the plain sentence", () => {
    expect(loadFailureFor([{ ...gone, stale: true }], gone.message, true)).toBeNull();
  });

  it("is the empty state when any resource with that sentence is empty", () => {
    expect(loadFailureFor([{ ...gone, stale: true }, gone], gone.message, false)).toEqual({ offline: true });
  });

  it("does not name the NAS for a failure that is not its absence", () => {
    const declined = { message: "pool not found", offline: false, stale: false };
    expect(loadFailureFor([declined], "pool not found", false)).toEqual({ offline: false });
  });

  it("names the NAS for any empty page while the shell says it is down", () => {
    const vague = { message: "pool.query timed out", offline: false, stale: false };
    expect(loadFailureFor([vague], "pool.query timed out", true)).toEqual({ offline: true });
  });
});
