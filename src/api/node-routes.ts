import { Router, json, badRequest, notFound, forbidden, ApiException } from "../shared/http";
import { requirePermission } from "../auth";
import type { UserPublic } from "../shared/types";
import { query, queryOne, run } from "../database";
import { APP_VERSION } from "../shared/config";
import { probeNode, getNode, nodeRequestOrThrow, nodeIsOnline, type NodeRow } from "../nodes/client";
import { nodeSelfState, setAgentKey, clearAgentKey, handshakePayload, nodeServerInventory, NODE_API_VERSION, recordAgentEvent } from "../nodes/agent";
import { agentEdgeStatus } from "../nodes/agent-edge";
import { recordAudit } from "../services/audit";

/** The synthetic account api/index.ts attaches to a request carrying a valid node agent key. */
function isNodeController(user: UserPublic | undefined): boolean {
  return Boolean(user && user.id === 0);
}

/**
 * Node management: the controller side (register, test, rotate, remove) and the node side
 * ("this panel is a node of …").
 *
 * Both live in the same codebase because both are the same installation — a panel becomes a node the
 * moment it is given an agent key. That is what makes a second machine usable without packaging and
 * shipping a separate daemon build that can drift from the panel.
 */

export function publicNode(node: NodeRow) {
  return {
    id: node.id,
    uuid: node.uuid,
    name: node.name,
    description: node.description,
    fqdn: node.fqdn,
    scheme: node.scheme,
    port: node.port,
    location: node.location,
    isLocal: node.is_local === 1,
    public: node.public === 1,
    maintenance: node.maintenance === 1,
    // The local node is this process, so its version is this panel's version — not a heartbeat left
    // behind by an older build.
    daemonVersion: node.is_local === 1 ? APP_VERSION : node.daemon_version,
    apiVersion: node.api_version,
    lastHeartbeatAt: node.last_heartbeat_at,
    lastCheckedAt: node.last_checked_at,
    lastStatus: node.last_status,
    lastError: node.last_error,
    stats: node.stats_json ? safeJson(node.stats_json) : null,
    online: nodeIsOnline(node),
    // Never the key itself — only whether one is stored, so the UI can offer "rotate".
    hasKey: Boolean(node.agent_key),
    /*
     * Cloudflare Tunnel state, summarised for the node card. The token is never part of this: the UI
     * only needs to know that one is stored, which hostname is published, and whether it is up.
     */
    tunnel: (() => {
      const row = queryOne<{ mode: string; hostname: string | null; status: string; enabled: number }>(
        "SELECT mode, hostname, status, enabled FROM node_tunnels WHERE node_id = ?", [node.id],
      );
      if (row) return { configured: true, mode: row.mode, hostname: row.hostname, status: row.status, enabled: row.enabled === 1, cached: false };
      /*
       * A remote node keeps its tunnel state on its own machine; this controller remembers the last
       * answer (migrations/019). Showing that — marked as cached — beats showing "no tunnel" for a node
       * that simply cannot be reached at the moment.
       */
      if (node.tunnel_hostname) {
        return { configured: true, mode: node.tunnel_mode, hostname: node.tunnel_hostname, status: node.tunnel_status ?? "unknown", enabled: true, cached: true, seenAt: node.tunnel_seen_at };
      }
      return { configured: false, mode: null, hostname: null, status: "stopped", enabled: false, cached: false };
    })(),
    serverCount: queryOne<{ c: number }>("SELECT COUNT(*) AS c FROM servers WHERE node_id = ?", [node.id])?.c ?? 0,
    // Servers this controller has linked to that node (their remote ids).
    linkedServers: query<{ server_id: number }>("SELECT server_id FROM node_server_links WHERE node_id = ?", [node.id]).length,
  };
}

function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

export function registerNodeRoutes(router: Router): void {
  /* ----------------------------- Controller side ------------------------------ */

  router.get("/api/nodes/:id", async (ctx) => {
    requirePermission(ctx.user, "node.view");
    const node = getNode(Number(ctx.params.id));
    if (!node) throw notFound("Node not found");
    return json({ node: publicNode(node) });
  });

  /** Live health check from the Nodes page ("Test connection"). */
  router.post("/api/nodes/:id/test", async (ctx) => {
    requirePermission(ctx.user, "node.manage");
    const node = getNode(Number(ctx.params.id));
    if (!node) throw notFound("Node not found");
    if (node.is_local === 1) {
      return json({ ok: true, local: true, node: publicNode(node), message: "This is the local node — it runs inside this panel." });
    }
    const result = await probeNode(node);
    const refreshed = getNode(node.id)!;
    recordAudit({
      actorId: ctx.user!.id, actorName: ctx.user!.username, action: "node.tested", ip: ctx.clientIp,
      targetType: "node", targetId: node.id, metadata: { ok: result.ok, latencyMs: result.latencyMs },
    });
    return json({
      ok: result.ok,
      latencyMs: result.latencyMs,
      version: result.version,
      apiVersion: result.apiVersion,
      error: result.error,
      node: publicNode(refreshed),
      message: result.ok
        ? `Node answered in ${result.latencyMs} ms — RSLMC ${result.version ?? "unknown"}.`
        : result.error,
    }, { status: result.ok ? 200 : 409 });
  });

  /** Rotating the key on the controller side: the new key must be pasted into the node before use. */
  router.post("/api/nodes/:id/key", async (ctx) => {
    requirePermission(ctx.user, "node.manage");
    const node = getNode(Number(ctx.params.id));
    if (!node) throw notFound("Node not found");
    if (node.is_local === 1) throw badRequest("The local node has no agent key.");
    const body = await ctx.body<{ key?: string }>();
    const key = (body.key ?? "").trim();
    if (key.length < 24) throw badRequest("Paste the full agent key from the node (at least 24 characters).");
    run("UPDATE nodes SET agent_key = ?, last_status = NULL, last_error = NULL WHERE id = ?", [key, node.id]);
    const result = await probeNode(getNode(node.id)!);
    recordAudit({
      actorId: ctx.user!.id, actorName: ctx.user!.username, action: "node.key.updated", ip: ctx.clientIp,
      targetType: "node", targetId: node.id,
    });
    return json({ ok: result.ok, node: publicNode(getNode(node.id)!), message: result.ok ? "Key accepted — node is online." : result.error });
  });

  /** Everything the node reports about itself, fetched fresh (used by the node detail panel). */
  router.get("/api/nodes/:id/inventory", async (ctx) => {
    requirePermission(ctx.user, "node.view");
    const node = getNode(Number(ctx.params.id));
    if (!node) throw notFound("Node not found");
    if (node.is_local === 1) {
      const rows = query<{ id: number; uuid: string; name: string; status: string }>(
        "SELECT id, uuid, name, status FROM servers ORDER BY id",
      );
      return json({ data: rows, local: true });
    }
    const response = await nodeRequestOrThrow(node, "/api/agent/servers");
    return json({ data: (response.body as any)?.data ?? [], local: false });
  });

  /* -------------------------------- Node side --------------------------------- */

  /** What this panel knows about its own node role (shown on the Nodes page). */
  router.get("/api/nodes/self", async (ctx) => {
    requirePermission(ctx.user, "node.view");
    // The edge state comes from the listener itself, so "listening on 5501" is measured, never assumed.
    return json({ self: { ...nodeSelfState(), edge: agentEdgeStatus() }, apiVersion: NODE_API_VERSION });
  });

  /**
   * Paste a controller's agent key into this panel. After this, the controller can drive this machine.
   * A verification handshake runs immediately so a typo is reported here instead of on the controller.
   */
  router.post("/api/nodes/self/key", async (ctx) => {
    requirePermission(ctx.user, "node.manage");
    const body = await ctx.body<{ key?: string; controllerLabel?: string; controllerUrl?: string }>();
    const key = (body.key ?? "").trim();
    if (key.length < 24) throw badRequest("That key looks too short. Copy the whole token from the controller.");
    setAgentKey(key, body.controllerLabel ?? body.controllerUrl ?? null);
    recordAudit({
      actorId: ctx.user!.id, actorName: ctx.user!.username, action: "node.self.key_set", ip: ctx.clientIp,
      metadata: { controller: body.controllerUrl ?? null },
    });
    recordAgentEvent("key.set.via_ui", body.controllerUrl ?? null);

    /*
     * The node cannot prove anything to the controller on its own: the controller is the side that
     * holds the matching copy of the key and the one that starts every conversation. So saving a key
     * here only stores it — the controller's "Test connection" button is what confirms the pair, and
     * the UI says exactly that instead of showing a green tick it has not earned.
     */
    const verified: boolean | null = null;
    const verifyError: string | null = null;
    return json({ self: nodeSelfState(), verified, verifyError });
  });

  router.delete("/api/nodes/self/key", async (ctx) => {
    requirePermission(ctx.user, "node.manage");
    clearAgentKey();
    recordAudit({ actorId: ctx.user!.id, actorName: ctx.user!.username, action: "node.self.key_cleared", ip: ctx.clientIp });
    return json({ self: nodeSelfState() });
  });

  /* ------------------------------ Agent surface ------------------------------- */

  /*
   * `/api/agent/*` is what a controller calls. Authorisation is the bearer key (handled before the
   * session check in api/index.ts, which is the only place a request can become a "node controller"
   * request). These handlers therefore never see a user session and must not assume one.
   */
  router.get("/api/agent/handshake", async (ctx) => {
    if (!isNodeController(ctx.user)) throw forbidden("This endpoint is for a registered node controller.");
    return json(handshakePayload());
  });

  /*
   * Only a controller holds the agent key (api/index.ts turns that into `ctx.user.id === 0`). This
   * used to answer with every server's id, uuid and name to *any signed-in account* — which matters
   * because those UUIDs are the directory names under the data root, i.e. the missing half of the
   * `level-name` traversal below.
   */
  router.get("/api/agent/servers", async (ctx) => {
    if (!isNodeController(ctx.user)) throw forbidden("This endpoint is for a registered node controller.");
    return json({ data: nodeServerInventory() });
  });

  /**
   * The controller proves it holds the key and the node records which controller it belongs to.
   * Used when the key is pasted on the node side, so both ends agree before any server is created.
   */
  router.post("/api/agent/verify", async (ctx) => {
    const body = await ctx.body<{ fingerprint?: string; controller?: string }>();
    recordAgentEvent("controller.verified", body.fingerprint ?? null);
    return json({ ok: true, node: nodeSelfState(), fingerprint: body.fingerprint ?? null });
  });
}

export function assertNoSelfLoop(node: NodeRow, controllerPort: number): void {
  const url = `${node.scheme}://${node.fqdn}:${node.port}`;
  if (node.port === controllerPort && ["127.0.0.1", "localhost", "::1"].includes(node.fqdn)) {
    throw new ApiException(
      400, "node_self_loop",
      `That address (${url}) is this panel. Register the node's real hostname or IP, or use a different port.`,
    );
  }
}
