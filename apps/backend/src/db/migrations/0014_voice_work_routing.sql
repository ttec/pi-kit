CREATE TABLE voice_work_assignments (
  chat_id TEXT NOT NULL REFERENCES voice_chats(id),
  target_instance_id TEXT NOT NULL,
  target_thread_id TEXT NOT NULL,
  presentation_json TEXT NOT NULL,
  use_kind TEXT NOT NULL CHECK(use_kind IN ('selected', 'read')),
  action_kind TEXT NOT NULL CHECK(action_kind IN ('select', 'read')),
  action_at INTEGER NOT NULL,
  is_current INTEGER NOT NULL DEFAULT 0 CHECK(is_current IN (0, 1)),
  PRIMARY KEY(chat_id, target_instance_id, target_thread_id)
);
CREATE UNIQUE INDEX voice_work_one_current ON voice_work_assignments(chat_id) WHERE is_current = 1;
