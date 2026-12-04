ALTER TABLE connections ADD COLUMN granted_scopes text[] NOT NULL DEFAULT '{}';
