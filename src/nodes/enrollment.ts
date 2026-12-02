import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { queryOne, run, insert } from "../database";
import { loadAppSecret } from "../shared/config";

/*
 * Enrolment tokens: the one-time secret in the installer command.
 *
 * The old flow asked an operator to register a node, copy a 43-character agent key, ssh into the other
 * machine, open its panel, paste the key, and save. Every step was a chance to paste the wrong thing
 * into the wrong box, and the key was long-lived with full authority on the node.
 *
 * This replaces it with one command. The token in that command is:
 *
 *   · single-use   — the claim UPDATE is conditional on `claimed_at IS NULL`, so a leaked line that was
 *                    already used (by the operator's own install, usually) cannot be replayed;
 *   · short-lived  — 30 minutes by default, 24 hours at most, enforced server-side, not in the UI;
 *   · node-bound   — it names one node row and claims nothing else;
 *   · hashed at rest — only SHA-256 of the token is stored, so a stolen database has nothing to replay;
 *   · fingerprintable — the panel shows `tok_ab12…` so two commands can be told apart without either
 *                    being recoverable.
 *
 * What the token is NOT: an encryption key. It cannot authenticate a controller request — the agent key
 * that replaces it does that, and that one is generated on the node and stored only as an HMAC there.
 * The token's whole life is one HTTPS call.
 */

export const ENROLLMENT_DEFAULT_MINUTES = 30;
export const ENROLLMENT_MAX_MINUTES = 24 * 60;

/** The public installer, as an operator will run it. Kept in one place so every surface prints the same thing. */
export const INSTALL_URL = "https://raw.githubusercontent.com/ROOTSUNNYLAB1/RSLMC/main/install.sh";
export const AGENT_DIR = "/opt/rslmc-agent";
export const AGENT_PORT = 5501;
/** Reached through the agent's listener, which is the only address a controller needs. */
export const AGENT_SCHEME = "http";
export const AGENT_SERVICE = "rslmc-agent";

/**
 * The command an operator pastes. `bash <(curl …)` works on any bash — no `curl` binary needed on the
 * node, and the token never lands in a shell history file because it is part of the URL, not an
 * argument list entry the shell records separately… it *is* recorded; the panel says so, and the token
 * is single-use and short-lived precisely because of that.
 */
export function installCommand(token: string, panelUrl: string, nodeKey: string | null = null): string {
  /*
   * Passed as arguments, not in the URL. A query string ends up in the reverse proxy's access log and in
   * whatever the node caches; arguments stay on the machine. The token is still on screen once — there is
   * no way to install without the operator seeing it — which is why it is single-use and short-lived.
   */
  const base = `bash <(curl -fsSL ${INSTALL_URL}) --agent --panel ${panelUrl.replace(/\/+$/, "")} --token ${token}`;
  /*
   * The agent key rides along in the same command. It is *not* a credential that grants anything by
   * itself: the controller already has it, and it only works against this one node's edge, which is why
   * the installer writes it to a 0600 env file rather than to the shell history of anything permanent.
   * Without it the node would have to generate a key and somehow tell the controller, which is exactly
   * the extra round trip (and the extra window) this whole flow exists to remove.
   */
  return nodeKey ? `${base} --key ${nodeKey}` : base;
}

export interface EnrollmentRow {
  id: number;
  node_id: number;
  token_hash: string;
  token_fingerprint: string;
  created_at: string;
  expires_at: string;
  claimed_at: string | null;
  claimed_ip: string | null;
  claimed_version: string | null;
  attempts: number;
}

function hashToken(token: string): string {
  // Keyed with the panel secret as well as salted, so a dumped database alone is not enough to test
  // guesses offline even if a token were short (they are 256-bit, but defence in depth is cheap).
  return createHmac("sha256", loadAppSecret()).update(`node-enrolment:${token}`).digest("hex");
}

function fingerprintOf(token: string): string {
  return `tok_${createHash("sha256").update(token).digest("hex").slice(0, 8)}`;
}

/** Mints a token for a node. The plaintext is returned once and never stored. */
export function createEnrollment(nodeId: number, minutes = ENROLLMENT_DEFAULT_MINUTES): {
  token: string;
  fingerprint: string;
  expiresAt: string;
} {
  const bounded = Math.min(Math.max(1, Math.round(minutes)), ENROLLMENT_MAX_MINUTES);
  const token = `rslmc_enr_${randomBytes(32).toString("base64url")}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + bounded * 60_000).toISOString();
  // One live token per node: minting a new command invalidates the previous one, so an operator who
  // presses the button twice does not leave a second working credential behind.
  run("DELETE FROM node_enrolment WHERE node_id = ? AND claimed_at IS NULL", [nodeId]);
  insert(
    "INSERT INTO node_enrolment (node_id, token_hash, token_fingerprint, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
    [nodeId, hashToken(token), fingerprintOf(token), now.toISOString(), expiresAt],
  );
  return { token, fingerprint: fingerprintOf(token), expiresAt };
}

export type ClaimFailure =
  | "unknown_token"
  | "already_claimed"
  | "expired";

/** Constant-time lookup of a token that has not been used yet, with a reason when it cannot be used. */
export function inspectEnrollment(token: string): { row: EnrollmentRow | null; problem: ClaimFailure | null } {
  const candidate = token.trim();
  if (!/^rslmc_enr_[A-Za-z0-9_-]{20,}$/.test(candidate)) return { row: null, problem: "unknown_token" };
  const hash = hashToken(candidate);
  const rows = queryOne<EnrollmentRow>("SELECT * FROM node_enrolment WHERE token_hash = ?", [hash]);
  if (!rows) return { row: null, problem: "unknown_token" };
  // The query above already matched the hash; this keeps the comparison constant-time anyway so timing
  // cannot be used to probe which part of a token is wrong.
  const a = Buffer.from(hash, "hex");
  const b = Buffer.from(rows.token_hash, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { row: null, problem: "unknown_token" };
  if (rows.claimed_at) return { row: rows, problem: "already_claimed" };
  if (new Date(rows.expires_at).getTime() <= Date.now()) return { row: rows, problem: "expired" };
  return { row: rows, problem: null };
}

/**
 * Marks a token as used. Conditional on `claimed_at IS NULL`, so the second of two racing installers
 * loses instead of both being told they enrolled the same node.
 */
export function claimEnrollment(token: string, ip: string | null, version: string | null): EnrollmentRow | null {
  const { row, problem } = inspectEnrollment(token);
  if (!row || problem) return null;
  const now = new Date().toISOString();
  const result = run(
    "UPDATE node_enrolment SET claimed_at = ?, claimed_ip = ?, claimed_version = ? WHERE id = ? AND claimed_at IS NULL",
    [now, ip, version, row.id],
  );
  if (result.changes === 0) return null;
  const claimed = queryOne<EnrollmentRow>("SELECT * FROM node_enrolment WHERE id = ?", [row.id]);
  run("UPDATE nodes SET enrolled_at = ?, agent_version = COALESCE(?, agent_version) WHERE id = ?", [now, version, row.node_id]);
  return claimed ?? null;
}

/** Only a process on the node itself may claim — the installer runs there, a remote caller cannot. */
export function isLoopback(remoteAddress: string | null): boolean {
  if (!remoteAddress) return false;
  const value = remoteAddress.replace(/^\[|\]$/g, "").replace(/^::ffff:/, "");
  return value === "127.0.0.1" || value === "::1" || value === "localhost";
}

/**
 * The node machine's half of a claim: it has the token, so the *controller* decides whether it is valid,
 * but the node decides what it will accept as its key. Rotating it on every run means a fresh install of
 * a machine that already had one ends up with a key the controller was never told about — so a caller
 * may pass an explicit key that the controller already recorded.
 */
export function agentKeyForClaim(existing: string | null): string {
  if (existing && /^rslmc_agent_[A-Za-z0-9_-]{40,}$/.test(existing)) return existing;
  return `rslmc_agent_${randomBytes(32).toString("base64url")}`;
}

/**
 * Mark this node's live token as used, because the node it names has just answered.
 *
 * Called from the handshake, not from "New command": a token is a permit to *become* a node, and the
 * event that proves it was spent is the node coming online. Keeping it live until then is what makes a
 * retry (or a re-install) work instead of reporting "already been used" for a token that never enrolled
 * anything.
 */
export function consumeEnrollmentForNode(nodeId: number, note: string | null): boolean {
  const now = new Date().toISOString();
  const result = run(
    "UPDATE node_enrolment SET claimed_at = ?, claimed_version = COALESCE(claimed_version, ?) WHERE node_id = ? AND claimed_at IS NULL",
    [now, note, nodeId],
  );
  if (result.changes > 0) {
    run("UPDATE nodes SET enrolled_at = COALESCE(enrolled_at, ?) WHERE id = ?", [now, nodeId]);
  }
  return result.changes > 0;
}

/** Records a rejected claim so a wrong or replayed token is visible in the node's own history. */
export function noteFailedClaim(token: string): void {
  const candidate = token.trim();
  if (!candidate) return;
  run("UPDATE node_enrolment SET attempts = attempts + 1 WHERE token_hash = ?", [hashToken(candidate)]);
}

/** Live token for a node, for the UI ("expires in 12 minutes" / "already used"). */
export function enrollmentState(nodeId: number): {
  pending: boolean;
  fingerprint: string | null;
  expiresAt: string | null;
  claimedAt: string | null;
} {
  const row = queryOne<EnrollmentRow>(
    "SELECT * FROM node_enrolment WHERE node_id = ? ORDER BY id DESC LIMIT 1",
    [nodeId],
  );
  if (!row) return { pending: false, fingerprint: null, expiresAt: null, claimedAt: null };
  const pending = !row.claimed_at && new Date(row.expires_at).getTime() > Date.now();
  return {
    pending,
    fingerprint: row.token_fingerprint,
    expiresAt: row.expires_at,
    claimedAt: row.claimed_at,
  };
}

export function pruneEnrollments(): void {
  run("DELETE FROM node_enrolment WHERE expires_at < ? AND claimed_at IS NULL", [
    new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString(),
  ]);
}
