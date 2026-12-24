import { describe, expect, it } from "vitest";
import { clientAddress, proxyTrust, trustProxy } from "../server/http.js";

describe("clientAddress", () => {
  /*
   * The property that matters. The rate limit is keyed on this value, so a
   * header the client can set must not be able to change it unless the
   * operator has said a proxy is the one setting it.
   */
  it("ignores forwarded headers unless a proxy is trusted", () => {
    expect(clientAddress({ "cf-connecting-ip": "1.2.3.4" }, "10.0.0.9", false)).toBe("10.0.0.9");
    expect(clientAddress({ "x-forwarded-for": "1.2.3.4" }, "10.0.0.9", false)).toBe("10.0.0.9");
  });

  it("does not believe cf-connecting-ip from a proxy that is not Cloudflare", () =>
    // nginx, Caddy and Traefik pass this header through from the client.
    expect(clientAddress({ "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9" }, "10.0.0.9", true)).toBe(
      "9.9.9.9",
    ));

  it("believes cf-connecting-ip when TRUST_PROXY says the proxy is Cloudflare", () =>
    expect(
      clientAddress(
        { "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9" },
        "10.0.0.9",
        proxyTrust("cloudflare"),
      ),
    ).toBe("1.2.3.4"));

  it("takes the entry the proxy added, not the one the client sent", () =>
    // The client wrote 6.6.6.6; the proxy appended the address it saw.
    expect(clientAddress({ "x-forwarded-for": "6.6.6.6, 1.2.3.4" }, "10.0.0.9", true)).toBe("1.2.3.4"));

  it("counts back one entry per proxy the operator declared", () =>
    expect(clientAddress({ "x-forwarded-for": "6.6.6.6, 1.2.3.4, 172.16.0.2" }, "10.0.0.9", proxyTrust("2"))).toBe(
      "1.2.3.4",
    ));

  it("falls back to the socket when a trusted proxy sent nothing", () =>
    expect(clientAddress({}, "10.0.0.9", true)).toBe("10.0.0.9"));

  it("does not treat an empty header as an address", () =>
    expect(clientAddress({ "cf-connecting-ip": "  " }, "10.0.0.9", true)).toBe("10.0.0.9"));
});

describe("trustProxy", () => {
  it("accepts the usual spellings of yes and nothing else", () => {
    for (const v of ["1", "true", "TRUE", "yes", "on", "cloudflare", "2"]) expect(trustProxy(v)).toBe(true);
    for (const v of [undefined, "", "0", "false", "no", "maybe"]) expect(trustProxy(v)).toBe(false);
  });
});
