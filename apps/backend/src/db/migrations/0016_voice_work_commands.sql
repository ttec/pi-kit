-- An attempted operation remains status-only even when there is no downstream receipt.
-- Keep bindings if the source or target is removed.
CREATE TABLE voice_work_commands (
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  intent_hash TEXT NOT NULL,
  command_id TEXT NOT NULL UNIQUE,
  creation_id TEXT NOT NULL UNIQUE,
  delivery_id TEXT NOT NULL UNIQUE,
  project_cwd TEXT NOT NULL,
  thread_id TEXT,
  mutation_started INTEGER NOT NULL DEFAULT 0,
  mutation_done INTEGER NOT NULL DEFAULT 0,
  delivery_started INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, turn_id)
);

-- No foreign key. Keep the attempted placement binding after a deleted draft.
CREATE TABLE voice_worktree_drafts (
  thread_id TEXT PRIMARY KEY,
  requested_json TEXT NOT NULL,
  placement_started INTEGER NOT NULL DEFAULT 0,
  planned_path TEXT,
  ready_json TEXT,
  actual_path TEXT
);
