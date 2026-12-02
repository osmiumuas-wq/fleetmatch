-- FleetMatch - Driver App Local SQLite WAL + STRICT Schema (DEC-009 v1.2.0)
-- Tested on SQLite >= 3.37 (Node 24 node:sqlite / Python sqlite3 3.50.4).
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- 1. Operational Sync Cache (safely replaced via REST GET /api/v1/driver/assignments?since=)
CREATE TABLE IF NOT EXISTS assignments_cache (
  trip_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  state TEXT NOT NULL,
  fencing_token INTEGER NOT NULL,
  pod_session_secret TEXT NOT NULL,
  lease_expires_utc TEXT NOT NULL,
  ewb_part_b_status TEXT NOT NULL,
  trip_payload_json TEXT NOT NULL,
  updated_utc TEXT NOT NULL
) STRICT;

-- 2. Frozen-Envelope Append-Only Evidence Outbox (NEVER altered across app migrations)
CREATE TABLE IF NOT EXISTS evidence_outbox (
  id TEXT PRIMARY KEY,
  trip_id TEXT NOT NULL,
  device_session_seq INTEGER NOT NULL DEFAULT 1,
  seq INTEGER NOT NULL,
  fencing_token INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  payload_schema_version INTEGER NOT NULL DEFAULT 1,
  canonical_payload_blob TEXT NOT NULL,
  media_local_uri TEXT,
  media_sha256 TEXT,
  device_signature TEXT NOT NULL,
  prev_chain_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL UNIQUE,
  ack_state TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (ack_state IN ('PENDING', 'ACCEPTED', 'QUARANTINED_E1', 'REJECTED_SUPERSEDED')),
  server_receipt_id TEXT,
  quarantine_reason TEXT,
  created_utc TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_evidence_trip_session_seq
  ON evidence_outbox (trip_id, device_session_seq, seq);

-- Abort DELETE while PENDING or QUARANTINED_E1 or missing TLS receipt
CREATE TRIGGER IF NOT EXISTS trg_evidence_no_unacked_delete
BEFORE DELETE ON evidence_outbox
WHEN OLD.ack_state IN ('PENDING', 'QUARANTINED_E1') OR OLD.server_receipt_id IS NULL
BEGIN
  SELECT RAISE(ABORT, 'EVIDENCE_OUTBOX_LOCKED: cannot delete un-acknowledged or quarantined evidence row');
END;

-- Prevent mutation of sealed evidence columns (incl. fencing_token, event_type, media_sha256)
CREATE TRIGGER IF NOT EXISTS trg_evidence_no_payload_mutation
BEFORE UPDATE OF id, trip_id, device_session_seq, seq, fencing_token, event_type, payload_schema_version, canonical_payload_blob, media_sha256, device_signature, prev_chain_hash, entry_hash, created_utc ON evidence_outbox
BEGIN
  SELECT RAISE(ABORT, 'EVIDENCE_OUTBOX_IMMUTABLE: sealed evidence fields cannot be modified');
END;

-- 3. Local Diagnostics Ring Buffer
CREATE TABLE IF NOT EXISTS diagnostics_log (
  diag_id INTEGER PRIMARY KEY AUTOINCREMENT,
  metric_key TEXT NOT NULL,
  metric_val REAL NOT NULL,
  recorded_utc TEXT NOT NULL
) STRICT;
