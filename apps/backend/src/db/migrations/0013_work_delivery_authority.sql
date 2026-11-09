ALTER TABLE work_deliveries ADD COLUMN actor TEXT CHECK (actor IS NULL OR length(actor) > 0);

CREATE TRIGGER work_delivery_actor_immutable
BEFORE UPDATE OF actor ON work_deliveries
WHEN NEW.actor IS NOT OLD.actor
BEGIN
  SELECT RAISE(ABORT, 'Work delivery actor is immutable');
END;

CREATE TABLE work_delivery_retired_targets (
  owner_instance_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  PRIMARY KEY (owner_instance_id, thread_id)
);

CREATE INDEX work_deliveries_target ON work_deliveries (owner_instance_id, thread_id);
