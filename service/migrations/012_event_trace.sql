-- Google's last-modified time of the event copy that produced the notification.
ALTER TABLE notifications ADD COLUMN google_updated_at timestamptz;

-- When each notice was first sent to a reader and when that reader acknowledged it.
CREATE TABLE notification_deliveries (
  consumer_id uuid NOT NULL REFERENCES consumers ON DELETE CASCADE,
  seq bigint NOT NULL REFERENCES notifications ON DELETE CASCADE,
  sent_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  acked_at timestamptz,
  PRIMARY KEY (consumer_id, seq)
);

CREATE INDEX notification_deliveries_seq ON notification_deliveries (seq);
