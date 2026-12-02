-- Node enrolment tokens (round 62).
--
-- Registering a node is now three fields and a command: the controller mints a short-lived token and
-- prints `bash <(curl …)` with it. The token is the *enrolment* secret — it can claim exactly one
-- node, once, before it expires. Only its SHA-256 hash is stored, so a copy of this database cannot
-- be replayed against a node.
--
-- `claimed_at` doubles as the single-use marker: the claim UPDATE is conditional on it being NULL, so
-- two machines racing the same token cannot both win (SQLite serialises the write).
CREATE TABLE IF NOT EXISTS node_enrolment (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  token_fingerprint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  claimed_at TEXT,
  claimed_ip TEXT,
  claimed_version TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_node_enrolment_node ON node_enrolment(node_id);

-- How a node was added, so the UI can say "installed with rslmc-agent" rather than guessing.
ALTER TABLE nodes ADD COLUMN agent_version TEXT;
ALTER TABLE nodes ADD COLUMN enrolled_at TEXT;
