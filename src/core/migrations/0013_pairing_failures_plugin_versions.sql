
  CREATE TABLE pairing_failures (at INTEGER NOT NULL);
  CREATE INDEX pairing_failures_at ON pairing_failures(at);
  ALTER TABLE credentials ADD COLUMN plugin_version TEXT;
  ALTER TABLE credentials ADD COLUMN plugin_version_at INTEGER;
  