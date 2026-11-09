-- Values remain in SecretStore. These rows own immutable native accounts and durable references only.
CREATE TABLE voice_config_dialogs (
  id TEXT PRIMARY KEY NOT NULL,
  binding_json TEXT NOT NULL,
  context_json TEXT,
  token TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE voice_config_operations (
  id TEXT PRIMARY KEY NOT NULL,
  fingerprint TEXT NOT NULL,
  identity_account TEXT UNIQUE,
  plan_json TEXT,
  attempt_id TEXT,
  result_json TEXT
);
CREATE TABLE voice_credential_versions (
  account TEXT PRIMARY KEY NOT NULL,
  operation_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  slot TEXT,
  purpose TEXT NOT NULL CHECK (purpose IN ('identity', 'credential')),
  state TEXT NOT NULL CHECK (state IN ('staging', 'ready', 'live', 'retired', 'tombstone'))
);
CREATE TABLE voice_credential_references (
  owner_key TEXT NOT NULL,
  slot TEXT NOT NULL,
  account TEXT NOT NULL REFERENCES voice_credential_versions(account),
  PRIMARY KEY (owner_key, slot)
);
CREATE INDEX voice_credential_reference_account ON voice_credential_references(account);
CREATE INDEX voice_credential_version_operation ON voice_credential_versions(operation_id, attempt_id);
