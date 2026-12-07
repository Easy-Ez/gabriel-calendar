-- Google revisions produced by a consumer's confirmed write, kept until the notification retention lapses.
CREATE TABLE event_writes (
  connection_id uuid NOT NULL REFERENCES connections,
  event_id text NOT NULL,
  version text,
  consumer_id uuid NOT NULL REFERENCES consumers ON DELETE CASCADE,
  written_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX event_writes_event ON event_writes (connection_id, event_id);
CREATE INDEX event_writes_retention ON event_writes (written_at);

-- The consumer whose write produced the notified revision.
ALTER TABLE notifications ADD COLUMN origin_consumer_id uuid;
