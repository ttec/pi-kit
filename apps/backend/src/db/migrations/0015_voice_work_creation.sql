-- Keep the result binding even if the source or destination is later removed.
-- Replaying a deleted result never creates another thread.
CREATE TABLE voice_work_creations (
  source_chat_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  thread_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY(source_chat_id, request_id)
);
