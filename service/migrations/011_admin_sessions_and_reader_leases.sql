CREATE TABLE admin_sessions (
  token_digest text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE INDEX admin_sessions_expires_at ON admin_sessions (expires_at);

-- Failed administrator sign-ins, counted per client address ("ip:<address>") and in total ("global").
CREATE TABLE admin_login_throttle (
  scope text PRIMARY KEY,
  failures integer NOT NULL,
  last_failure_at timestamptz NOT NULL,
  locked_until timestamptz
);

-- A notification reader holds a renewable lease instead of a database connection.
ALTER TABLE consumers
  ADD COLUMN reader_lease uuid,
  ADD COLUMN reader_lease_until timestamptz;
