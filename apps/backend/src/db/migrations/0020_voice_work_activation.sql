-- Keep activation with its creation receipt even if the active thread later changes.
ALTER TABLE voice_work_commands ADD COLUMN activation_done INTEGER NOT NULL DEFAULT 0;

-- A read may update assignment activity without changing the selected default.
ALTER TABLE voice_work_assignments ADD COLUMN selection_revision INTEGER NOT NULL DEFAULT 0;
