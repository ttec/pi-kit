# ADR-0003: pi session files are the source of truth; SQLite holds UI metadata

Status: Accepted
Date: 2026-10-15

> Runtime storage update: [ADR-0037](0037-async-sqlite.md) supersedes the driver and database-encryption details below. The async backend uses AppThreat SQLite, creates private plaintext databases and refuses encrypted profiles without modifying their originals. Credential storage remains separate.

## Context

pi persists every session as a JSONL tree under `~/.pi/agent/sessions/--<cwd>--/<ts>_<id>.jsonl`
(entries with `id`/`parentId`; types such as `message`, `model_change`, `compaction`,
`branch_summary`, `custom`, `label`, `session_info`). `SessionManager` lists, opens, forks,
branches and navigates them, and the `pi` CLI reads the same files. Duplicating that content into
an app schema would create two sources of truth and break CLI interop.

## Decision

- pi's session files are canonical for conversation content, branches, compaction, labels and
  model changes. SQLite also caches conversation events for replay.
- SQLite (`better-sqlite3-multiple-ciphers`, `pi-kit.sqlite` under the backend data folder, configured by `PI_KIT_DATA_DIR`; desktop launches use Electron `userData`, while server installs supply their own data folder) holds:
  - `threads`: id (== pi session id), session_path, cwd, title, pinned, archived,
    last_opened_at, updated_at.
  - `thread_events`: AG-UI replay log.
  - `runs`: active-run lock rows.
  - `settings`: UI preferences (theme, layout, last workspace).
  - `workspaces`: known cwds.
- Thread listing is served from `threads`; a background job reconciles it with
  `SessionManager.listAll()` so sessions created by the CLI appear in the app.
- The app does not lock session files. Reconciliation detects external changes by mtime, and
  connecting to an idle thread rebuilds stale replay history from the session file.
- Deleting a thread in the app deletes its JSONL, via trash when available, as pi does.

### Voice chats

- Pi-Kit owns the durable voice record in its SQLite database. This covers normalized configuration,
  conversation records, confirmed plugin checkpoints, assignments, and delivery metadata. Voice-triggered
  work uses the work chat's session file. A voice handoff records a reference and delivery state.
- Canonical operational payloads needed for exact input, delivery, deduplication, or resume stay in the
  owning backend under its configured database protection and scoped access controls. Visible history
  is a separate projection. Apply the history redaction policy before model-bound search or export,
  regardless of screen redaction preferences.
- A checkpoint is opaque JSON owned by one voice chat and its fixed plugin and profile. Pi-Kit tracks the
  format version, revision, and confirmation. The adapter handles supported formats, explicitly migrates
  them, or reports `STATE_INCOMPATIBLE`. Any fallback to visible-text reconstruction is identified and
  confirmed. Partial audio and transcripts are transient.
- Pi-Kit binds the validated plugin, profile, schema version, and entire fixed configuration at creation.
  The registered plugin owns field validation and defaults. Saved canonical values are independent of
  later template or plugin-default changes. The credential store holds service credential values.
  Voice configuration carries logical slot references. Keep credential values out of both the
  configuration and opaque checkpoint JSON.
- Plugin settings and runtime capabilities are limited to the registered editor, chat, or session as
  applicable. The Pi-Kit master token stays with the host. Only the authorized adapter receives scoped
  runtime access and the credentials required by its configured services.

## Consequences

- Export uses pi's HTML exporter. `/share` and `/bug` are disabled commands.
- Schema migrations cover only the metadata tables; pi migrates its own format on load.
- Voice data follows its own format policies.
- While the app holds a thread open, concurrent CLI writes are detected, not prevented.
