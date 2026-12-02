import { APP_VERSION, PORT } from "../shared/config";
import { isAgentKey } from "./agent";
import { getSetting } from "../database";

/*
 * The agent edge: port 5501.
 *
 * A node enrolled with `rslmc-agent` sits behind a listener on 5501. That listener is the node's public
 * surface, and it exists for one reason: the panel's own port should not be the thing you publish.
 * Publishing the panel means publishing a login page, a file manager, a terminal and every admin route to
 * the internet — even when a Cloudflare Tunnel, an IP allow-list and TLS are all correct, one mistake in
 * front of it exposes all of that. Publishing 5501 exposes the API and nothing else: every `/api/*` path
 * needs this node's key, the UI is not served at all, and anything that is not `/api/...` is a 404.
 *
 * The whole API, not just `/api/agent/*`: a controller forwards ordinary per-server requests (console,
 * files, properties, power, backups) to the node's own routes, and if the edge only carried the agent
 * surface those would answer 404 on every node — a panel that looks connected and does nothing.
 *
 * What it does, in order, per request:
 *   1. `GET /health` → public, no secrets, so a tunnel and an uptime check can prove the edge is alive.
 *   2. Every `/api/*` path must carry `Authorization: Bearer rslmc_agent_…` and that key must be the one
 *      this node enrolled with (HMAC-compared, constant time). Anything else is 404, not 403: a random
 *      scanner gets no confirmation that this is an RSLMC agent, and `/api/auth/login` is not reachable
 *      without the key, so the published surface cannot be brute-forced through.
 *   3. The request is re-issued on loopback against the panel's own API with the same key, so the normal
 *      agent authorisation path runs — this listener never becomes a second, weaker door.
 *
 * It is HTTP on purpose: TLS belongs to whatever terminates in front of it (Cloudflare, Caddy, nginx).
 * The installer prints the exact Cloudflare Zero Trust service line, and the panel says "http://…:5501".
 */

export const AGENT_EDGE_HEADER = "x-rslmc-agent-edge";

export interface AgentEdgeOptions {
  /** Port to bind. 5501 by default; an operator can move it, and the panel shows whatever was used. */
  port?: number;
  /** Host to bind. 0.0.0.0 by default so a tunnel sidecar can reach it. */
  host?: string;
}

export interface AgentEdgeServer {
  port: number;
  host: string;
  stop: () => void;
}

let running: AgentEdgeServer | null = null;

/** True when this install was enrolled as an agent (rather than used stand-alone). */
export function agentEdgeEnabled(): boolean {
  return Boolean(getSetting("node.agent_key_hash", null));
}

export function agentEdgeStatus(): { running: boolean; port: number | null; host: string | null } {
  return { running: Boolean(running), port: running?.port ?? null, host: running?.host ?? null };
}

export function startAgentEdge(options: AgentEdgeOptions = {}): AgentEdgeServer | null {
  if (running) return running;
  const port = Number(options.port ?? process.env.RSLMC_AGENT_PORT ?? 5501);
  const host = options.host ?? process.env.RSLMC_AGENT_HOST ?? "0.0.0.0";
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[rslmc-agent] RSLMC_AGENT_PORT=${options.port} is not a port; the edge was not started.`);
    return null;
  }
  if (port === PORT) {
    console.error(`[rslmc-agent] The edge port (${port}) is the panel's own port. Set RSLMC_AGENT_PORT to something else.`);
    return null;
  }

  try {
    const server = Bun.serve({
      port,
      hostname: host,
      // Agent calls carry file uploads and backups; the panel's own limit is the real one.
      maxRequestBodySize: 2 * 1024 * 1024 * 1024,
      idleTimeout: 60,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/health") {
          return Response.json({
            service: "rslmc-agent",
            version: APP_VERSION,
            // No key, no fingerprint, no hostname: a public health check must not describe the machine.
            ok: true,
          });
        }
        /*
         * API only. The panel's HTML, its JS bundle and its login form are never served through the
         * edge — a node that is reachable from the internet should answer requests from its controller,
         * not present a second copy of the UI to whoever finds the hostname.
         */
        if (!url.pathname.startsWith("/api/")) {
          return new Response("Not found", { status: 404 });
        }
        const bearer = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
        if (!bearer || !isAgentKey(bearer)) {
          // 404 rather than 401: do not confirm to a scanner that this port is an RSLMC agent.
          return new Response("Not found", { status: 404 });
        }
        /*
         * Re-issue on loopback. The panel re-checks the same key (isAgentKey runs again there), so the
         * edge adds reachability, not authority — there is exactly one place that decides what a
         * controller may do, and it is the panel.
         */
        const target = `http://127.0.0.1:${PORT}${url.pathname}${url.search}`;
        const headers = new Headers(req.headers);
        headers.delete("host");
        headers.delete("connection");
        headers.delete("transfer-encoding");
        headers.delete("content-length");
        headers.set(AGENT_EDGE_HEADER, "5501");
        headers.set("x-rslmc-client-ip", "agent-edge");
        try {
          const upstream = await fetch(target, {
            method: req.method,
            headers,
            body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
            // @ts-expect-error Bun supports streaming request bodies with duplex
            duplex: "half",
            signal: AbortSignal.timeout(120_000),
          });
          // Hand the response back as a stream: backups and file downloads must not be buffered twice.
          return new Response(upstream.body, {
            status: upstream.status,
            headers: upstream.headers,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return Response.json(
            { error: { code: "agent_edge_upstream", message: `The panel on this node did not answer: ${message}` } },
            { status: 502 },
          );
        }
      },
    });
    running = { port: server.port ?? port, host, stop: () => { void server.stop(true); running = null; } };
    console.log(`[rslmc-agent] Edge listening on ${host}:${running.port} (paths: /health, /api/agent/*)`);
    return running;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[rslmc-agent] Could not listen on ${host}:${port} — ${message}`);
    console.error(`[rslmc-agent] The panel keeps running without its edge; change RSLMC_AGENT_PORT or free the port.`);
    return null;
  }
}

export function stopAgentEdge(): void {
  running?.stop();
}
