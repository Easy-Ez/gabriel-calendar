ALTER TABLE connect_sessions
  ADD COLUMN requested_features text[],
  ADD COLUMN upgrade_consumer_id uuid REFERENCES consumers(id);
