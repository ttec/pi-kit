-- Real tracked runner outcomes retained for the originating voice thread.
CREATE TABLE voice_work_events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  request_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  identity_json TEXT NOT NULL UNIQUE,
  result_json TEXT NOT NULL,
  questions_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX voice_work_events_request ON voice_work_events(request_id, sequence);
CREATE TABLE voice_work_event_receipts (
  event_id TEXT NOT NULL REFERENCES voice_work_events(event_id) ON DELETE CASCADE,
  source_json TEXT NOT NULL,
  accepted_at INTEGER,
  decision_json TEXT,
  PRIMARY KEY (event_id, source_json)
);
