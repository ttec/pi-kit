-- Ordinary handoff observations. Legacy proof rows remain historical and are never replayed.
CREATE TABLE work_delivery_observations (
  request_id TEXT PRIMARY KEY,
  intake_json TEXT NOT NULL,
  actor TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('voice', 'workbench')),
  sender_json TEXT,
  observation_json TEXT NOT NULL
);
