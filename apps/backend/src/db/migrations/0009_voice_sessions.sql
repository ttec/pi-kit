-- One current owner per chat. Terminal sessions and operation journals survive replacement.
CREATE TABLE voice_session_owners (
  chat_id TEXT PRIMARY KEY NOT NULL REFERENCES voice_chats(id),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  session_id TEXT
);
CREATE TABLE voice_sessions (
  session_id TEXT PRIMARY KEY NOT NULL,
  chat_id TEXT NOT NULL REFERENCES voice_chats(id),
  record_json TEXT NOT NULL
);
CREATE TABLE voice_session_starts (
  start_id TEXT PRIMARY KEY NOT NULL,
  chat_id TEXT NOT NULL REFERENCES voice_chats(id),
  record_json TEXT NOT NULL
);
CREATE TABLE voice_session_challenges (
  token TEXT PRIMARY KEY NOT NULL,
  record_json TEXT NOT NULL
);
CREATE TABLE voice_session_admissions (
  session_id TEXT NOT NULL REFERENCES voice_sessions(session_id),
  category TEXT NOT NULL CHECK (category IN ('finalTranscript', 'checkpoint')),
  operation_id TEXT NOT NULL,
  PRIMARY KEY (session_id, category, operation_id)
);
