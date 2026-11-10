-- A confirmed mutation is consumed durably before the app action starts.
CREATE TABLE voice_confirmed_actions (
  session_id TEXT NOT NULL,
  instruction_turn_id TEXT NOT NULL,
  confirmation_turn_id TEXT NOT NULL,
  command_id TEXT NOT NULL UNIQUE,
  thread_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  outcome TEXT,
  PRIMARY KEY (session_id, instruction_turn_id),
  UNIQUE (session_id, confirmation_turn_id)
);
