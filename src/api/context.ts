import { parseCookies } from "../shared/http";
import { TRUST_PROXY } from "../shared/config";
import { resolveClientIp } from "../security/client-ip";
import type { RequestContext } from "../shared/http";

/*
 * Two bugs lived here:
 *
 *   1. `x-forwarded-for` was read left-most-first. That entry is whatever the client chose to send;
 *      every real proxy *appends*, so the trustworthy value is the right-most hop.
 *   2. `x-real-ip` was honoured even with TRUST_PROXY off, so anyone could set one header and mint a
 *      fresh rate-limit bucket per request. Forwarded headers now only count when the operator has
 *      said a proxy is in front (RSLMC_TRUST_PROXY).
 */
export function clientIp(req: Request): string {
  // Bun.serve provides the socket address through server.requestIP; the wrapper copies it here.
  const socketIp = req.headers.get("x-rslmc-client-ip") ?? "unknown";
  return resolveClientIp({ socketIp, headers: req.headers, trust: TRUST_PROXY }).ip;
}

export function buildContext(req: Request, url: URL, params: Record<string, string>, cookiesHeader?: string | null): RequestContext {
  const cookies = parseCookies(cookiesHeader ?? req.headers.get("cookie"));
  const cookieJar: string[] = [];
  return {
    req,
    url,
    params,
    headers: req.headers,
    clientIp: clientIp(req),
    cookies,
    async body<T = any>(): Promise<T> {
      const contentType = req.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        try {
          return (await req.json()) as T;
        } catch {
          const { badRequest } = await import("../shared/http");
          throw badRequest("Request body is not valid JSON");
        }
      }
      return {} as T;
    },
    query(key: string) {
      return url.searchParams.get(key);
    },
    setCookie(cookie: string) {
      cookieJar.push(cookie);
    },
  };
}

