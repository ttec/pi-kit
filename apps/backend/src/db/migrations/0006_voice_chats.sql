-- Voice chats belong to this database's instance. project_cwd is the exact owner-side path.
CREATE TABLE voice_chats (
  id                     TEXT PRIMARY KEY NOT NULL,
  create_id              TEXT NOT NULL UNIQUE,
  create_fingerprint     TEXT NOT NULL,
  project_cwd            TEXT NOT NULL,
  title                  TEXT NOT NULL,
  created_at             INTEGER NOT NULL,
  plugin_id              TEXT NOT NULL,
  profile_id             TEXT NOT NULL,
  config_schema_version  INTEGER NOT NULL CHECK (config_schema_version >= 1),
  fixed_config           TEXT NOT NULL,
  mutable_config         TEXT NOT NULL,
  config_revision        INTEGER NOT NULL CHECK (config_revision >= 0),
  provenance             TEXT NOT NULL
);
