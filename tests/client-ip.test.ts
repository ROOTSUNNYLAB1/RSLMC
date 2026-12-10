import { describe, expect, test } from "bun:test";
import { describeTrust, parseTrustProxy, resolveClientIp } from "../src/security/client-ip";

/*
 * The panel behind a proxy (nginx, Caddy, Cloudflare, a free tunnel) is the normal deployment, and
 * getting the client address wrong there has two visible consequences: every visitor shares one
 * rate-limit bucket, and the activity log blames the proxy for everything. Getting it wrong in the
 * other direction is worse — an unauthenticated client forging `x-forwarded-for` to mint unlimited
 * login attempts. These tests pin both directions down.
 */

const headers = (init: Record<string, string>) => new Headers(init);

describe("client address resolution", () => {
  test("without trust, forwarded headers are ignored", () => {
    const result = resolveClientIp({
      socketIp: "10.0.0.5",
      headers: headers({ "x-forwarded-for": "203.0.113.9", "x-real-ip": "203.0.113.9", "cf-connecting-ip": "203.0.113.9" }),
      trust: 0,
    });
    expect(result).toEqual({ ip: "10.0.0.5", source: "socket" });
  });

  test("with one trusted hop, the right-most x-forwarded-for entry wins", () => {
    // A client that sends its own list must not be believed: proxies append, so the last entry is
    // the address the proxy actually saw.
    const result = resolveClientIp({
      socketIp: "127.0.0.1",
      headers: headers({ "x-forwarded-for": "1.2.3.4, 198.51.100.7" }),
      trust: 1,
    });
    expect(result).toEqual({ ip: "198.51.100.7", source: "forwarded" });
  });

  test("cf-connecting-ip wins over x-forwarded-for when trusted", () => {
    const result = resolveClientIp({
      socketIp: "127.0.0.1",
      headers: headers({ "cf-connecting-ip": "198.51.100.20", "x-forwarded-for": "1.2.3.4, 10.9.9.9" }),
      trust: 1,
    });
    expect(result).toEqual({ ip: "198.51.100.20", source: "forwarded" });
  });

  test("two trusted hops walk past the CDN and the load balancer", () => {
    const result = resolveClientIp({
      socketIp: "10.0.0.5",
      headers: headers({ "x-forwarded-for": "203.0.113.9, 198.51.100.7, 10.1.1.1" }),
      trust: 2,
    });
    expect(result).toEqual({ ip: "198.51.100.7", source: "forwarded" });
  });

  test("a chain shorter than the configured hops falls back to the oldest entry", () => {
    const result = resolveClientIp({
      socketIp: "10.0.0.5",
      headers: headers({ "x-forwarded-for": "203.0.113.9" }),
      trust: 4,
    });
    expect(result).toEqual({ ip: "203.0.113.9", source: "forwarded" });
  });

  test("x-real-ip is used only when trusted and no chain is present", () => {
    const trusted = resolveClientIp({ socketIp: "10.0.0.5", headers: headers({ "x-real-ip": "203.0.113.44" }), trust: 1 });
    const ignored = resolveClientIp({ socketIp: "10.0.0.5", headers: headers({ "x-real-ip": "203.0.113.44" }), trust: 0 });
    expect(trusted.ip).toBe("203.0.113.44");
    expect(ignored.ip).toBe("10.0.0.5");
  });

  test("ports and IPv6 brackets are stripped so buckets do not split per connection", () => {
    expect(resolveClientIp({ socketIp: "10.0.0.5:5555", headers: headers({}), trust: 0 }).ip).toBe("10.0.0.5");
    expect(resolveClientIp({ socketIp: "[2001:db8::1]:443", headers: headers({}), trust: 0 }).ip).toBe("2001:db8::1");
    expect(resolveClientIp({ socketIp: "[2001:db8::1]", headers: headers({}), trust: 0 }).ip).toBe("2001:db8::1");
  });

  test("an empty header value never produces a blank address", () => {
    const result = resolveClientIp({ socketIp: "10.0.0.5", headers: headers({ "x-forwarded-for": "  ,  " }), trust: 1 });
    expect(result.ip).toBe("10.0.0.5");
  });

  test("RSLMC_TRUST_PROXY parsing accepts the values an operator actually writes", () => {
    expect(parseTrustProxy(undefined)).toBe(0);
    expect(parseTrustProxy("")).toBe(0);
    expect(parseTrustProxy("false")).toBe(0);
    expect(parseTrustProxy("0")).toBe(0);
    expect(parseTrustProxy("true")).toBe(1);
    expect(parseTrustProxy("1")).toBe(1);
    expect(parseTrustProxy("2")).toBe(2);
    expect(parseTrustProxy("yes")).toBe(1);
    expect(parseTrustProxy("nonsense")).toBe(0);
    expect(parseTrustProxy("999")).toBe(16);
  });

  test("the Settings copy explains the current state and what to change", () => {
    expect(describeTrust(0)).toContain("RSLMC_TRUST_PROXY=1");
    expect(describeTrust(1)).toContain("one proxy hop");
    expect(describeTrust(3)).toContain("3 proxy hops");
  });
});
