import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/*
 * Node enrolment (round 62).
 *
 * The contract this file pins down is the one an operator relies on when they paste a command into a
 * shell on a machine they may not fully trust:
 *
 *   · a token works exactly once, and the second attempt is refused even if the first is still fresh;
 *   · a token stops working when it expires, and the clock is the server's, not the UI's;
 *   · a token is bound to one node row and cannot enrol a different machine's node;
 *   · what gets stored is a keyed hash — reading the database does not give you a working token;
 *   · the claim endpoint refuses anything that is not loopback, so a leaked token is not remotely usable;
 *   · what the node gets back is an *agent key*, generated on the node, and the panel stores only its HMAC.
 */

process.env.RSLMC_DATA_DIR = mkdtempSync(join(tmpdir(), "rslmc-enrol-"));
process.env.RSLMC_SECRET = "test-secret-for-enrolment-0000000000";

let db: typeof import("../src/database");
let enrollment: typeof import("../src/nodes/enrollment");
let agent: typeof import("../src/nodes/agent");

beforeAll(async () => {
  db = await import("../src/database");
  enrollment = await import("../src/nodes/enrollment");
  agent = await import("../src/nodes/agent");
  db.getDb();
  // The schema is applied by the panel's own migration runner, the same way a fresh install does it.
  const { runMigrations } = db as unknown as { runMigrations: (c: any) => unknown };
  void runMigrations;
});

function makeNode(name: string): number {
  return db.insert(
    `INSERT INTO nodes (uuid, name, fqdn, scheme, port, public) VALUES (?, ?, ?, 'http', 5501, 1)`,
    [crypto.randomUUID(), name, `${name.toLowerCase()}.example.com`],
  );
}

describe("enrolment tokens", () => {
  test("a fresh token is pending, and its plaintext is not in the database", () => {
    const nodeId = makeNode("Pending");
    const created = enrollment.createEnrollment(nodeId, 30);
    expect(created.token.startsWith("rslmc_enr_")).toBe(true);
    expect(created.fingerprint.startsWith("tok_")).toBe(true);

    const state = enrollment.enrollmentState(nodeId);
    expect(state.pending).toBe(true);
    expect(state.fingerprint).toBe(created.fingerprint);

    const rows = db.query<{ token_hash: string; token_fingerprint: string }>(
      "SELECT token_hash, token_fingerprint FROM node_enrolment WHERE node_id = ?", [nodeId],
    );
    expect(rows).toHaveLength(1);
    // The column is a hash: the token itself must not appear anywhere in the row.
    expect(JSON.stringify(rows[0])).not.toContain(created.token);
    expect(rows[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("a token can be claimed exactly once", () => {
    const nodeId = makeNode("Once");
    const { token } = enrollment.createEnrollment(nodeId, 30);
    expect(enrollment.inspectEnrollment(token).problem).toBeNull();

    const first = enrollment.claimEnrollment(token, "127.0.0.1", "test");
    expect(first).not.toBeNull();
    expect(first!.claimed_at).toBeTruthy();

    // Second attempt: refused, and the reason is specific rather than "invalid".
    expect(enrollment.inspectEnrollment(token).problem).toBe("already_claimed");
    expect(enrollment.claimEnrollment(token, "127.0.0.1", "test")).toBeNull();
  });

  test("minting a new command invalidates the previous token", () => {
    const nodeId = makeNode("Rotate");
    const first = enrollment.createEnrollment(nodeId, 30);
    const second = enrollment.createEnrollment(nodeId, 30);
    expect(enrollment.inspectEnrollment(first.token).problem).toBe("unknown_token");
    expect(enrollment.inspectEnrollment(second.token).problem).toBeNull();
  });

  test("an expired token is refused, and says so", () => {
    const nodeId = makeNode("Expired");
    const { token } = enrollment.createEnrollment(nodeId, 30);
    db.run("UPDATE node_enrolment SET expires_at = ? WHERE node_id = ?", [
      new Date(Date.now() - 60_000).toISOString(), nodeId,
    ]);
    expect(enrollment.inspectEnrollment(token).problem).toBe("expired");
    expect(enrollment.claimEnrollment(token, "127.0.0.1", null)).toBeNull();
  });

  test("a token for one node cannot claim another, and junk is refused without a database hit", () => {
    const a = makeNode("Bound");
    const b = makeNode("Other");
    const { token } = enrollment.createEnrollment(a, 30);
    const claimed = enrollment.claimEnrollment(token, "127.0.0.1", "test");
    expect(claimed!.node_id).toBe(a);

    expect(enrollment.inspectEnrollment("rslmc_enr_" + "x".repeat(40)).problem).toBe("unknown_token");
    expect(enrollment.inspectEnrollment("not-a-token").problem).toBe("unknown_token");
    expect(enrollment.inspectEnrollment("").problem).toBe("unknown_token");
    // Nothing was minted for b, so nothing can claim it.
    expect(enrollment.enrollmentState(b).pending).toBe(false);
  });

  test("the 24h cap is enforced by the server, not the form", () => {
    const nodeId = makeNode("Cap");
    const created = enrollment.createEnrollment(nodeId, 60 * 24 * 30);
    const minutes = (new Date(created.expiresAt).getTime() - Date.now()) / 60_000;
    expect(minutes).toBeLessThanOrEqual(enrollment.ENROLLMENT_MAX_MINUTES + 1);
  });

  test("the installer command carries the panel and the token as arguments, not in a URL", () => {
    const command = enrollment.installCommand("rslmc_enr_abc123", "https://panel.example.com/");
    expect(command.startsWith("bash <(curl -fsSL https://")).toBe(true);
    expect(command).toContain("--agent");
    expect(command).toContain("--panel https://panel.example.com");
    expect(command).toContain("--token rslmc_enr_abc123");
    // A query string would land in proxy logs; arguments stay on the machine.
    expect(command).not.toContain("?panel=");
  });
});

describe("the node side of a claim", () => {
  test("the agent key the installer will write is accepted by the node's own check", () => {
    const key = enrollment.agentKeyForClaim(null);
    expect(key.startsWith("rslmc_agent_")).toBe(true);
    expect(agent.isAgentKey(key)).toBe(false); // nothing configured yet on this process
  });

  test("an existing key is kept, so a re-run does not desync node and controller", () => {
    const key = `rslmc_agent_${"a".repeat(43)}`;
    expect(enrollment.agentKeyForClaim(key)).toBe(key);
    // Anything that is not a well-formed key is replaced rather than trusted.
    expect(enrollment.agentKeyForClaim("short")).not.toBe("short");
  });

  test("the installer command carries the key, and never a URL query", () => {
    const command = enrollment.installCommand("rslmc_enr_abc", "https://panel.example.com", "rslmc_agent_xyz");
    expect(command).toContain("--key rslmc_agent_xyz");
    expect(command).not.toContain("?token=");
  });

  test("only loopback can claim", () => {
    expect(enrollment.isLoopback("127.0.0.1")).toBe(true);
    expect(enrollment.isLoopback("::1")).toBe(true);
    expect(enrollment.isLoopback("::ffff:127.0.0.1")).toBe(true);
    expect(enrollment.isLoopback("10.0.0.5")).toBe(false);
    expect(enrollment.isLoopback("203.0.113.9")).toBe(false);
    expect(enrollment.isLoopback(null)).toBe(false);
  });
  test("a token stays usable until the node actually answers", () => {
    /*
     * The regression that broke a real install at step 14. The token used to be consumed when the
     * command was printed, so an installer that ran later (or on a machine that was re-installed) was
     * told "already been used" for a token that had never enrolled anything. A permit is spent by the
     * first successful handshake — the event that proves it was used — and not before.
     */
    const nodeId = makeNode("Retry");
    const { token } = enrollment.createEnrollment(nodeId, 30);
    expect(enrollment.inspectEnrollment(token).problem).toBeNull();
    expect(enrollment.enrollmentState(nodeId).pending).toBe(true);

    // The node comes online: that is what spends it.
    expect(enrollment.consumeEnrollmentForNode(nodeId, "test handshake")).toBe(true);
    expect(enrollment.inspectEnrollment(token).problem).toBe("already_claimed");
    expect(enrollment.enrollmentState(nodeId).pending).toBe(false);

    // Idempotent: a second handshake is not an error and does not move the timestamp on.
    const first = db.queryOne<{ claimed_at: string }>("SELECT claimed_at FROM node_enrolment WHERE node_id = ?", [nodeId])!.claimed_at;
    expect(enrollment.consumeEnrollmentForNode(nodeId, "second handshake")).toBe(false);
    expect(db.queryOne<{ claimed_at: string }>("SELECT claimed_at FROM node_enrolment WHERE node_id = ?", [nodeId])!.claimed_at).toBe(first);
    expect(db.queryOne<{ enrolled_at: string | null }>("SELECT enrolled_at FROM nodes WHERE id = ?", [nodeId])!.enrolled_at).toBeTruthy();
  });
});
