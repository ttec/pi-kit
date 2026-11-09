-- Immutable delivery lineage for replacements of excluded SDK queue objects.
CREATE TABLE work_queue_predecessors (
  predecessor_request_id TEXT PRIMARY KEY REFERENCES work_deliveries(request_id),
  replacement_request_id TEXT NOT NULL REFERENCES work_deliveries(request_id),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  CHECK (predecessor_request_id <> replacement_request_id),
  UNIQUE (replacement_request_id, ordinal)
);
