-- Provider submission is distinct from model interpretation and audible playback.
-- Existing accepted/decided records remain pending until presentation is confirmed.
ALTER TABLE voice_work_event_receipts ADD COLUMN presented_at INTEGER;
