/**
 * Who is actually making this request?
 *
 * `Bun.serve`'s `requestIP()` reports the TCP peer, which is the truth only when the browser talks
 * to the panel directly. Put nginx, Caddy, a Cloudflare tunnel or a free tunnel (localtunnel, ngrok)
 * in front and every request arrives from the proxy's address: the per-IP rate limiter then has a
 * single bucket for the whole internet, so one busy client throttles everybody, and the activity log
 * records the proxy's IP against every action.
 *
 * The forwarded headers are the fix — but only when the operator says a proxy is in front, because
 * a client can send `x-forwarded-for` itself and forge an unlimited number of rate-limit buckets.
 * That is the whole design decision here:
 *
 *   - Default (no `RSLMC_TRUST_PROXY`): the socket address. Unforgeable.
 *   - `RSLMC_TRUST_PROXY=1` (or `true`): trust the right-most forwarded hop. The right-most entry is
 *     the one the *last* proxy appended; anything to its left came from the client and is only
 *     believed when `RSLMC_TRUST_PROXY` names a hop count, which is what a CDN plus a load balancer
 *     needs. Never the left-most: that is the value an attacker controls.
 *   - `RSLMC_TRUST_PROXY=<n>`: trust the address `n` hops from the right.
 *
 * The chosen header order matters too: `cf-connecting-ip` is set by Cloudflare itself and cannot be
 * forged through their edge, so it wins when present and trusted.
 */

export interface ClientIpOptions {
  /** The socket peer, as reported by the server. */
  socketIp: string;
  headers: Headers;
  /** `RSLMC_TRUST_PROXY` as parsed by {@link parseTrustProxy}. */
  trust: number;
}

/** Normalises `RSLMC_TRUST_PROXY` / `RSLMC_TRUSTED_HOPS`: unset or 0 means "trust nothing". */
export function parseTrustProxy(raw: string | undefined): number {
  if (!raw) return 0;
  const value = raw.trim().toLowerCase();
  if (value === "" || value === "0" || value === "false" || value === "no" || value === "off") return 0;
  if (value === "1" || value === "true" || value === "yes" || value === "on") return 1;
  const hops = Number.parseInt(value, 10);
  return Number.isFinite(hops) && hops > 0 ? Math.min(hops, 16) : 0;
}

/** `x-forwarded-for` is a comma list, oldest hop first. */
function forwardedChain(headers: Headers): string[] {
  const raw = headers.get("x-forwarded-for");
  if (!raw) return [];
  return raw.split(",").map((part) => part.trim()).filter(Boolean);
}

/** Trims the brackets and port a proxy may leave on an IPv6 / IPv4 literal. */
function clean(address: string): string {
  let value = address.trim();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end > 0) value = value.slice(1, end);
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(value)) {
    value = value.slice(0, value.lastIndexOf(":"));
  }
  return value || "unknown";
}

/**
 * Returns the address the panel should attribute the request to, plus where the answer came from so
 * the activity log and the Settings page can be honest about it.
 */
export function resolveClientIp(options: ClientIpOptions): { ip: string; source: "socket" | "forwarded" } {
  const { socketIp, headers, trust } = options;
  const socket = clean(socketIp);
  if (trust <= 0) return { ip: socket, source: "socket" };

  // Cloudflare's own header: trustworthy only because we are already told to trust a proxy.
  const cf = headers.get("cf-connecting-ip");
  if (cf && cf.trim()) return { ip: clean(cf), source: "forwarded" };

  const chain = forwardedChain(headers);
  if (chain.length === 0) {
    const real = headers.get("x-real-ip");
    return real && real.trim() ? { ip: clean(real), source: "forwarded" } : { ip: socket, source: "socket" };
  }

  // Walk from the right (closest to us) — the first `trust` hops are proxies, so the client is the
  // entry just past them. Clamp to the left-most entry when the chain is shorter than configured.
  const index = Math.max(0, chain.length - trust);
  const candidate = chain[index] ?? chain[chain.length - 1]!;
  const ip = clean(candidate);
  return ip === "unknown" ? { ip: socket, source: "socket" } : { ip, source: "forwarded" };
}

/** Human-readable summary for the Settings page: what the panel believes and why. */
export function describeTrust(trust: number): string {
  if (trust === 0) {
    return "Proxy headers are ignored: the panel attributes every request to the socket address. "
      + "Behind nginx, Caddy, Cloudflare or a tunnel that is the proxy itself, so all visitors share one "
      + "rate-limit bucket. Set RSLMC_TRUST_PROXY=1 to use the forwarded address instead.";
  }
  if (trust === 1) {
    return "Trusting one proxy hop: the panel uses the address in cf-connecting-ip / x-forwarded-for. "
      + "Only enable this when a proxy you control sits in front of the panel — a direct visitor can forge "
      + "that header.";
  }
  return `Trusting ${trust} proxy hops: the client is the address ${trust} entries from the right of `
    + "x-forwarded-for. Use this for CDN → load balancer → panel chains.";
}
