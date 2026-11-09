-- Canonical voice records are separate from pi work-chat session files.
CREATE TABLE voice_history (
  chat_id TEXT NOT NULL REFERENCES voice_chats(id),
  history_seq INTEGER NOT NULL CHECK(history_seq > 0 AND history_seq <= 9007199254740991),
  message_id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL REFERENCES voice_sessions(session_id),
  state TEXT NOT NULL CHECK(state IN ('reserved', 'final', 'discarded')),
  row_revision INTEGER NOT NULL DEFAULT 0 CHECK(row_revision >= 0 AND row_revision <= 9007199254740991),
  item_json TEXT,
  PRIMARY KEY(chat_id, history_seq)
);
CREATE TABLE voice_utterances (
  session_id TEXT NOT NULL REFERENCES voice_sessions(session_id),
  utterance_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  history_seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  input_id TEXT,
  partial_revision INTEGER NOT NULL,
  final_json TEXT,
  PRIMARY KEY(session_id, utterance_id),
  FOREIGN KEY(chat_id, history_seq) REFERENCES voice_history(chat_id, history_seq)
);
CREATE INDEX voice_history_reservations ON voice_history(chat_id, state, history_seq);
CREATE TABLE voice_inputs (
  chat_id TEXT NOT NULL REFERENCES voice_chats(id),
  input_id TEXT NOT NULL,
  session_id TEXT NOT NULL REFERENCES voice_sessions(session_id),
  text TEXT NOT NULL,
  message_id TEXT NOT NULL,
  history_seq INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('stored', 'unknown', 'applied')),
  attempt_session_id TEXT,
  PRIMARY KEY(chat_id, input_id),
  FOREIGN KEY(chat_id, history_seq) REFERENCES voice_history(chat_id, history_seq)
);
CREATE TABLE voice_checkpoints (
  chat_id TEXT NOT NULL REFERENCES voice_chats(id),
  revision INTEGER NOT NULL CHECK(revision > 0 AND revision <= 9007199254740991),
  session_id TEXT NOT NULL REFERENCES voice_sessions(session_id),
  session_json TEXT NOT NULL,
  write_id TEXT NOT NULL,
  request_json TEXT NOT NULL,
  checkpoint_json TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  PRIMARY KEY(chat_id, revision),
  UNIQUE(chat_id, write_id)
);
CREATE TABLE voice_received_events (
  session_id TEXT NOT NULL REFERENCES voice_sessions(session_id),
  seq INTEGER NOT NULL CHECK(seq > 0 AND seq <= 9007199254740991),
  event_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0 CHECK(completed IN (0, 1)),
  PRIMARY KEY(session_id, seq),
  UNIQUE(session_id, event_id)
);
CREATE TABLE voice_handoff_history (
  chat_id TEXT NOT NULL REFERENCES voice_chats(id),
  request_id TEXT NOT NULL,
  history_seq INTEGER NOT NULL,
  accepted_json TEXT NOT NULL,
  status_revision INTEGER NOT NULL DEFAULT 0 CHECK(status_revision >= 0 AND status_revision <= 9007199254740991),
  PRIMARY KEY(chat_id, request_id),
  FOREIGN KEY(chat_id, history_seq) REFERENCES voice_history(chat_id, history_seq)
);
