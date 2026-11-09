-- Operational delivery metadata; pi JSONL remains the work transcript.
CREATE TABLE work_delivery_enrollment (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  record_json TEXT NOT NULL
);
CREATE TABLE work_delivery_continuity (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  record_json TEXT NOT NULL
);
CREATE TABLE work_deliveries (
  request_id TEXT PRIMARY KEY,
  owner_instance_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  intake_json TEXT NOT NULL,
  intake_hash TEXT NOT NULL,
  prepared_json TEXT,
  record_json TEXT NOT NULL,
  delivery_revision INTEGER NOT NULL CHECK (delivery_revision >= 0),
  outbox_order INTEGER UNIQUE,
  queue_entry_id TEXT,
  retry_confirmation_id TEXT,
  tombstone INTEGER NOT NULL DEFAULT 0 CHECK (tombstone IN (0, 1))
);
CREATE TABLE work_sender_intents (
  request_id TEXT PRIMARY KEY,
  original_json TEXT NOT NULL,
  intake_json TEXT NOT NULL,
  observation_json TEXT,
  voice_chat_ref_json TEXT,
  handoff_revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE work_delivery_attempts (
  attempt_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  claim_id TEXT NOT NULL UNIQUE,
  artifact_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('claimed', 'invoking', 'sdkAccepted', 'handled', 'visible', 'closed', 'unknown')),
  fence_id TEXT,
  proof_json TEXT
);
CREATE INDEX work_delivery_attempts_request ON work_delivery_attempts(request_id);
CREATE TABLE work_delivery_confirmations (
  confirmation_id TEXT PRIMARY KEY,
  binding_json TEXT NOT NULL,
  original_intake_json TEXT,
  consumed_attempt_id TEXT
);
