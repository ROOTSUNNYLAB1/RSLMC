import { beforeEach, describe, expect, test } from "bun:test";

/*
 * The panel is often reached through a free tunnel (localtunnel, ngrok) or a small VPS behind
 * Cloudflare. Those edges answer their *own* 429/502/503 when they are busy — the request never
 * reaches RSLMC — and the operator sees "a proxy refused this request" for a marketplace call that
 * would have worked half a second later. Idempotent calls are retried with a short backoff; anything
 * that mutates is not, because replaying "start server" must not happen twice.
 *
 * `fetch` is stubbed per test: no network, no timing dependence beyond the backoff itself.
 */

type Call = { url: string; method: string };

let calls: Call[] = [];
let script: (call: Call, index: number) => Response | Promise<Response>;

function edgeResponse(status: number, body = "edge says no", headers: Record<string, string> = {}): Response {
  // No `x-rslmc-version`, no JSON error envelope: exactly what a tunnel's error page looks like.
  return new Response(body, { status, headers: { "content-type": "text/html", ...headers } });
}

function panelResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "x-rslmc-version": "2026.12.10.39" },
  });
}

let api: typeof import("../frontend/lib/api");

beforeEach(async () => {
  calls = [];
  script = () => panelResponse({ ok: true });
  (globalThis as any).fetch = async (input: any, init: any = {}) => {
    const call = { url: String(input), method: (init.method ?? "GET").toUpperCase() };
    calls.push(call);
    return script(call, calls.length - 1);
  };
  // Fresh module per test: the client keeps module-level state (csrf, panel version).
  api = await import(`../frontend/lib/api?t=${Math.random()}`);
});

describe("edge failures", () => {
  test("a GET that hits a transient tunnel 429 is retried and succeeds", async () => {
    script = (_call, index) => (index === 0 ? edgeResponse(429) : panelResponse({ data: [] }));
    const result = await api.api.get<{ data: unknown[] }>("/api/software/paper/versions?experimental=false");
    expect(result).toEqual({ data: [] });
    expect(calls.length).toBe(2);
  });

  test("two bad hops still recover on the third attempt", async () => {
    script = (_call, index) => (index < 2 ? edgeResponse(503) : panelResponse({ data: "ok" }));
    const result = await api.api.get<{ data: string }>("/api/software");
    expect(result.data).toBe("ok");
    expect(calls.length).toBe(3);
  });

  test("after the retries are spent the operator gets the honest tunnel message", async () => {
    script = () => edgeResponse(429);
    const error = await api.api.get("/api/software").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(api.ApiError);
    expect((error as InstanceType<typeof api.ApiError>).code).toBe("edge_blocked");
    expect((error as InstanceType<typeof api.ApiError>).status).toBe(429);
    expect((error as Error).message).toContain("never reached");
    expect((error as Error).message).toContain("free tunnel");
    // 1 original + 2 retries
    expect(calls.length).toBe(3);
  });

  test("a POST is never replayed, even when the edge looks transient", async () => {
    script = () => edgeResponse(503);
    const error = await api.api.post("/api/servers/1/power", { action: "start" }).catch((caught: unknown) => caught);
    expect((error as InstanceType<typeof api.ApiError>).status).toBe(503);
    expect(calls.length).toBe(1);
  });

  test("a real panel 429 is not retried — the panel said no for a reason", async () => {
    script = () => new Response(
      JSON.stringify({ error: { code: "rate_limited", message: "Too many login attempts." } }),
      { status: 429, headers: { "content-type": "application/json", "x-rslmc-version": "2026.12.10.39" } },
    );
    const error = await api.api.post("/api/auth/login", { username: "a", password: "b" }).catch((caught: unknown) => caught);
    expect((error as InstanceType<typeof api.ApiError>).code).toBe("rate_limited");
    expect(calls.length).toBe(1);
  });

  test("a 403 from the edge keeps the WAF wording and is not retried", async () => {
    script = () => edgeResponse(403, "<html>blocked by WAF</html>");
    const error = await api.api.get("/api/servers").catch((caught: unknown) => caught);
    expect((error as Error).message).toContain("WAF");
    expect(calls.length).toBe(1);
  });

  test("a Cloudflare block is named as Cloudflare", async () => {
    script = () => edgeResponse(429, "rate limited", { "cf-ray": "8f00-AM" });
    script = (_call, index) => (index < 3 ? edgeResponse(429, "rate limited", { "cf-ray": "8f00-AM" }) : panelResponse({}));
    const error = await api.api.get("/api/servers").catch((caught: unknown) => caught);
    expect((error as Error).message).toContain("Cloudflare");
  });
});
