import { describe, expect, it } from "vitest";
import { handleNetworkRoutes, mergeAliases } from "../server/routes/network.js";
import { ctxFor, fakeNas } from "./nasroutes-harness.js";

const v4 = { address: "192.168.1.10", netmask: 24, type: "INET" };
const second = { address: "10.0.0.5", netmask: 8, type: "INET" };
const v6 = { address: "fd00::10", netmask: 64, type: "INET6" };

describe("mergeAliases", () => {
  it("changes nothing when the form sent no address", () => {
    expect(mergeAliases([v4, v6], {}, false)).toBeUndefined();
  });

  it("replaces the first IPv4 address and keeps every other one", () => {
    expect(mergeAliases([v4, second, v6], { primary: { address: "192.168.1.20", netmask: 24 } }, false)).toEqual([
      { address: "192.168.1.20", netmask: 24, type: "INET" },
      second,
      v6,
    ]);
  });

  it("adds an IPv4 address to an interface that only had IPv6", () => {
    expect(mergeAliases([v6], { primary: { address: "192.168.1.20", netmask: 24 } }, false)).toEqual([
      { address: "192.168.1.20", netmask: 24, type: "INET" },
      v6,
    ]);
  });

  it("drops fixed IPv4 when DHCP is turned on, and leaves IPv6 alone", () => {
    expect(mergeAliases([v4, second, v6], { dhcp: true }, false)).toEqual([v6]);
  });

  it("refuses what is not an address, and a prefix that cannot be one", () => {
    expect(() => mergeAliases([], { primary: { address: "192.168.1.256", netmask: 24 } }, false)).toThrow(/address/);
    expect(() => mergeAliases([], { primary: { address: "192.168.1.2", netmask: 40 } }, false)).toThrow(/prefix/);
  });
});

const iface = { id: "eno1", ipv4_dhcp: false, mtu: 1500, description: "uplink", aliases: [v4, second, v6] };

describe("editing an interface", () => {
  const put = async (body: unknown) => {
    const nas = fakeNas({ "interface.query": [iface], "interface.update": true });
    const { ctx, res } = ctxFor(nas, "PUT", "/api/network/interfaces/eno1", body);
    await handleNetworkRoutes(ctx);
    return { nas, res, patch: nas.calls.find((c) => c.method === "interface.update")?.params[1] };
  };

  it("sends only the MTU when only the MTU changed", async () => {
    const { patch } = await put({
      dhcp: false,
      description: "uplink",
      mtu: 9000,
      primary: { address: "192.168.1.10", netmask: 24 },
    });
    // The whole point: the address list is not sent at all, so the second
    // IPv4 and the IPv6 cannot be dropped by a change to the MTU.
    expect(patch).toEqual({ mtu: 9000 });
  });

  it("clears a description when it is sent empty", async () => {
    const { patch } = await put({ description: "" });
    expect(patch).toEqual({ description: "" });
  });

  it("touches nothing when nothing changed", async () => {
    const { nas, res } = await put({ dhcp: false, description: "uplink", mtu: 1500 });
    expect(nas.methods()).not.toContain("interface.update");
    expect(res.out.body).toMatchObject({ unchanged: true });
  });

  it("refuses an MTU that is not one", async () => {
    await expect(put({ mtu: 12 })).rejects.toThrow(/MTU/);
  });
});

describe("the confirmation window", () => {
  it("is read from the NAS, so a reload finds it", async () => {
    const nas = fakeNas({ "interface.checkin_waiting": 41 });
    const { ctx, res } = ctxFor(nas, "GET", "/api/network/checkin?c=one");
    await handleNetworkRoutes(ctx);
    expect(res.out.body).toEqual({ waiting: true, secondsLeft: 41, reachable: true });
  });

  it("reports none when the NAS has none", async () => {
    const nas = fakeNas({ "interface.checkin_waiting": null });
    const { ctx, res } = ctxFor(nas, "GET", "/api/network/checkin?c=two");
    await handleNetworkRoutes(ctx);
    expect(res.out.body).toEqual({ waiting: false, secondsLeft: 0, reachable: true });
  });

  it("is still counted down when the NAS stops answering after an apply", async () => {
    let dead = false;
    const nas = fakeNas({
      "interface.commit": () => {
        dead = true;
        nas.connected = false;
        throw new Error("The connection to the NAS dropped.");
      },
      "interface.checkin_waiting": () => {
        if (dead) throw new Error("not connected");
        return null;
      },
    });
    const commit = ctxFor(nas, "POST", "/api/network/commit", { timeout: 60 });
    await handleNetworkRoutes(commit.ctx);
    // Not an error: the change may well have applied.
    expect(commit.res.out.body).toMatchObject({ ok: true, lostContact: true });

    const poll = ctxFor(nas, "GET", "/api/network/checkin");
    await handleNetworkRoutes(poll.ctx);
    const body = poll.res.out.body as { waiting: boolean; secondsLeft: number; reachable: boolean };
    expect(body.waiting).toBe(true);
    expect(body.reachable).toBe(false);
    expect(body.secondsLeft).toBeGreaterThan(50);
  });

  it("forgets the window when the NAS refuses the apply outright", async () => {
    const nas = fakeNas({
      "interface.commit": () => {
        throw new Error("There are no pending interface changes.");
      },
      "interface.checkin_waiting": null,
    });
    const commit = ctxFor(nas, "POST", "/api/network/commit?c=three", {});
    await expect(handleNetworkRoutes(commit.ctx)).rejects.toThrow(/no pending/);
    const poll = ctxFor(nas, "GET", "/api/network/checkin?c=three");
    await handleNetworkRoutes(poll.ctx);
    expect(poll.res.out.body).toMatchObject({ waiting: false });
  });
});
