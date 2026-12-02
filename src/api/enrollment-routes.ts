import { randomUUID } from "node:crypto";
import { insert, queryOne, run } from "../database";
import { ApiException, json, badRequest, validate, v } from "../shared/http";
import type { Router } from "../shared/http";
import { requirePermission } from "../auth";
import { recordAudit } from "../services/audit";
import { PORT } from "../shared/config";
import { assertNoSelfLoop, publicNode } from "./node-routes";
import { assertNodeHostAllowed } from "../nodes/address";
import { getNode, probeNode } from "../nodes/client";
import { isLoopback } from "../nodes/enrollment";
import { generateAgentKey } from "../nodes/agent";
import {
  agentKeyForClaim,
  inspectEnrollment,
  AGENT_PORT,
  AGENT_SCHEME,
  createEnrollment,
  enrollmentState,
  installCommand,
  pruneEnrollments,
  ENROLLMENT_DEFAULT_MINUTES,
} from "../nodes/enrollment";

/*
 * "Add a node" — the guided path.
 *
 * The old path was five inputs (host, port, scheme, name, description), a 43-character key shown once,
 * a second visit to the other machine to paste it, and a "Test connection" that could only work after
 * all of that. Four of those five inputs are things the panel can work out itself, and the key is a
 * thing the machine can hand over by itself once it is running.
 *
 * So this endpoint does the whole job:
 *   1. register the node row (name + domain are all it asks for),
 *   2. mint a single-use enrolment token, valid for 30 minutes,
 *   3. return one command that installs `rslmc-agent` on that machine, enrols it, and leaves it
 *      listening on port 5501 with a key of its own.
 *
 * The node's address is stored as the agent's listener (<domain>:5501) because that is what the
 * controller will actually call: the agent is the public surface, and the panel behind it stays on
 * whatever port the operator chose. Cloudflare Zero Trust (or any reverse proxy) forwards the domain to
 * 5501, which is exactly what the installer prints at the end.
 */
const AGENT_DEFAULT_DOMAIN_NOTE =
  "The domain is used for the agent's listener on port 5501 — point your Cloudflare Tunnel (or any reverse proxy) at that port.";

/** Accepts a bare domain, a domain with :port, or a full URL, and returns the host to dial. */
function normalizeDomain(raw: string): { fqdn: string; port: number; note: string | null } {
  const value = raw.trim();
  if (!value) throw badRequest("Enter the domain this node will be reached at, e.g. node1.example.com");
  let rest = value;
  let explicitPort: number | null = null;
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(rest);
  if (scheme) {
    if (!/^https?$/i.test(scheme[1]!)) throw badRequest("Only http and https are supported for a node address.");
    rest = rest.slice(scheme[0].length);
    if (scheme[1]!.toLowerCase() === "https") explicitPort = 443;
  }
  rest = rest.split("/")[0]!.split("?")[0]!.split("#")[0]!.trim();
  const withPort = /^(.*):(\d{1,5})$/.exec(rest);
  if (withPort) {
    rest = withPort[1]!;
    explicitPort = Number(withPort[2]);
    if (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535) {
      throw badRequest("That port is not usable — it must be between 1 and 65535.");
    }
  }
  rest = rest.replace(/^\[|\]$/g, "").toLowerCase();
  if (!rest) throw badRequest("Enter a domain, e.g. node1.example.com");
  if (rest === "localhost" || rest.endsWith(".localhost")) {
    throw badRequest("localhost is this machine. A node is another machine — give its domain or its LAN address.");
  }
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(rest) || rest.includes(":");
  if (!isIp && !/^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(rest)) {
    throw badRequest(`“${rest}” is not a domain. Use something like node1.example.com, or an IP address.`);
  }
  /*
   * Port rules, stated once:
   *   · a full https URL keeps 443 (that is what a tunnel serves),
   *   · a bare domain means the agent's listener, 5501,
   *   · an explicit port always wins — an operator who typed :8443 meant it.
   */
  const port = explicitPort ?? AGENT_PORT;
  const note = explicitPort === null || explicitPort === AGENT_PORT ? AGENT_DEFAULT_DOMAIN_NOTE : null;
  return { fqdn: rest, port, note };
}

export function registerEnrollmentRoutes(api: Router): void {
  api.post("/api/nodes/enroll", async (ctx) => {
    requirePermission(ctx.user, "node.manage");
    pruneEnrollments();
    const body = await ctx.body<Record<string, unknown>>();
    const input = validate(
      {
        name: v.string({ min: 2, max: 60, pattern: /^[A-Za-z0-9 _.@-]+$/ }),
        domain: v.string({ min: 3, max: 300 }),
        location: v.string({ max: 120, optional: true }),
        description: v.string({ max: 300, optional: true }),
        minutes: v.number({ min: 5, max: 1440, optional: true, integer: true }),
      },
      body,
    );

    const address = normalizeDomain(input.domain!);
    const exists = queryOne("SELECT id FROM nodes WHERE name = ?", [input.name]);
    if (exists) throw badRequest("A node with that name already exists");
    assertNoSelfLoop({ scheme: AGENT_SCHEME as "http", fqdn: address.fqdn, port: address.port } as any, PORT);
    await assertNodeHostAllowed(address.fqdn);

    /*
     * The node row is created immediately, with no agent key of its own: the *machine* will hand one
     * over when it enrols (src/nodes/enrollment-node.ts). Registering the row first means the operator
     * sees the node in the list with "waiting for the installer" on it instead of a command that points
     * at something that does not exist yet.
     */
    const id = insert(
      `INSERT INTO nodes (uuid, name, description, fqdn, scheme, port, location, public, agent_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, NULL)`,
      [randomUUID(), input.name, input.description ?? null, address.fqdn, AGENT_SCHEME, address.port, input.location ?? null],
    );
    recordAudit({
      actorId: ctx.user!.id, actorName: ctx.user!.username, action: "node.enrol.created", ip: ctx.clientIp,
      targetType: "node", targetId: id, metadata: { address: `${AGENT_SCHEME}://${address.fqdn}:${address.port}` },
    });

    const enrollment = createEnrollment(id, input.minutes ?? ENROLLMENT_DEFAULT_MINUTES);
    /*
     * The key is generated here, not on the node: the controller is the only party that can keep it, the
     * controller is the only party that needs it, and a node that receives it at install time never has
     * to trust a second exchange. Stored in the clear in a column no list endpoint returns, because it
     * has to be sent with every request (see nodes/client.ts).
     */
    const nodeKey = agentKeyForClaim(null);
    run("UPDATE nodes SET agent_key = ? WHERE id = ?", [nodeKey, id]);
    const panelUrl = panelPublicUrl(ctx);
    return json(
      {
        node: publicNode(getNode(id)!),
        enrollment: {
          fingerprint: enrollment.fingerprint,
          expiresAt: enrollment.expiresAt,
          minutes: input.minutes ?? ENROLLMENT_DEFAULT_MINUTES,
        },
        command: installCommand(enrollment.token, panelUrl, nodeKey),
        agent: { scheme: AGENT_SCHEME, port: address.port, host: address.fqdn },
        addressNote: address.note,
        panelUrl,
      },
      { status: 201 },
    );
  });

  /** A fresh command for an existing node (token expired, or the operator closed the dialog). */
  api.post("/api/nodes/:id/enroll-command", async (ctx) => {
    requirePermission(ctx.user, "node.manage");
    const node = getNode(Number(ctx.params.id));
    if (!node) throw new ApiException(404, "node_not_found", "That node does not exist.");
    if (node.is_local === 1) throw badRequest("This panel is the controller — it is not a node of itself.");
    const enrollment = createEnrollment(node.id, ENROLLMENT_DEFAULT_MINUTES);
    // A fresh command re-issues the key it will install, so the two always agree.
    const nodeKey = agentKeyForClaim(node.agent_key);
    run("UPDATE nodes SET agent_key = ? WHERE id = ?", [nodeKey, node.id]);
    recordAudit({
      actorId: ctx.user!.id, actorName: ctx.user!.username, action: "node.enrol.command", ip: ctx.clientIp,
      targetType: "node", targetId: node.id,
    });
    return json({
      enrollment: { fingerprint: enrollment.fingerprint, expiresAt: enrollment.expiresAt, minutes: ENROLLMENT_DEFAULT_MINUTES },
      command: installCommand(enrollment.token, panelPublicUrl(ctx), nodeKey),
      agent: { scheme: node.scheme, port: node.port, host: node.fqdn },
    });
  });

  /*
   * ------------------------------ Node side (loopback) ------------------------------
   *
   * The token lives in *this* panel's database, so the controller is who validates it. The node machine
   * has the token but not the table, which is why the installer asks this endpoint first: it is the
   * machine that must accept the controller's request, so it needs to know the controller's answer
   * before it prints a success line. Loopback-only, because the endpoint hands out nothing the caller
   * did not already have — it only confirms or refuses a token it is given.
   */
  api.post("/api/nodes/enroll/confirm", async (ctx) => {
    const remote = ctx.headers.get("x-rslmc-client-ip");
    if (!isLoopback(remote)) {
      return json(
        {
          ok: false,
          loopback: false,
          message: "This endpoint only answers on the machine it runs on. Run the installer there.",
        },
        { status: 403 },
      );
    }
    const body = await ctx.body<{ token?: string }>();
    const { row, problem } = inspectEnrollment(typeof body.token === "string" ? body.token : "");
    return json({
      ok: !problem && Boolean(row),
      loopback: true,
      // "not in this database" is not the same as wrong: this panel may simply be a different install.
      problem: problem ?? null,
      nodeId: row?.node_id ?? null,
      controller: row ? queryOne<{ name: string }>("SELECT name FROM nodes WHERE id = ?", [row.node_id])?.name ?? null : null,
    });
  });

  /** Whether the installer has been used yet — polled by the dialog so it can flip to "enrolled". */
  api.get("/api/nodes/:id/enrollment", async (ctx) => {
    requirePermission(ctx.user, "node.view");
    const node = getNode(Number(ctx.params.id));
    if (!node) throw new ApiException(404, "node_not_found", "That node does not exist.");
    const state = enrollmentState(node.id);
    return json({
      ...state,
      agentVersion: node.agent_version ?? null,
      enrolledAt: node.enrolled_at ?? null,
      hasKey: Boolean(node.agent_key),
      online: Boolean(node.daemon_version),
    });
  });

  /**
   * "I ran the command, now check" — the button in the dialog.
   * A real request to the node, so the answer is what the panel actually sees, not a timer.
   */
  api.post("/api/nodes/:id/verify-enrollment", async (ctx) => {
    requirePermission(ctx.user, "node.manage");
    const node = getNode(Number(ctx.params.id));
    if (!node) throw new ApiException(404, "node_not_found", "That node does not exist.");
    const probe = await probeNode(node);
    const refreshed = getNode(node.id)!;
    if (probe.ok) {
      run("UPDATE nodes SET enrolled_at = COALESCE(enrolled_at, ?) WHERE id = ?", [new Date().toISOString(), node.id]);
    }
    return json({
      ok: probe.ok,
      error: probe.error,
      node: publicNode(getNode(node.id)!),
      exited: Boolean(refreshed.last_status === "offline"),
    });
  });
}

/**
 * The URL the operator's browser is on — what the node's installer prints and what the panel shows.
 *
 * Taken from the request (host header, honouring a proxy's `x-forwarded-proto`), because that is the
 * address that demonstrably works from wherever the operator is. A panel configured with a domain
 * behind a tunnel should hand that domain to the node, not the LAN address it happens to bind.
 */
function panelPublicUrl(ctx: { headers: Headers; url: URL }): string {
  const forwardedHost = ctx.headers.get("x-forwarded-host");
  const host = forwardedHost ?? ctx.headers.get("host") ?? ctx.url.host;
  const proto = ctx.headers.get("x-forwarded-proto") ?? (ctx.url.protocol.replace(":", "") || "http");
  return `${proto}://${host}`.replace(/\/+$/, "");
}

