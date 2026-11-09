-- Navigation invalidates history snapshots even when the leaf returns to the same position.
CREATE TABLE history_navigation (
  thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991)
);

-- Cursor states are held in memory. The private signing key lets a restarted owner distinguish
-- an authentic cursor whose state is gone from a modified or fabricated cursor.
CREATE TABLE history_cursor_key (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  signing_key BLOB NOT NULL CHECK (length(signing_key) = 32)
);
