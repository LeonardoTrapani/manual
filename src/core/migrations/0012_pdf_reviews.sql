
  ALTER TABLE reviews ADD COLUMN cleared_json TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE reviews ADD COLUMN erasures_seen_at INTEGER;
  CREATE TABLE local_files (
    document_id TEXT PRIMARY KEY REFERENCES documents(id),
    device_id TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    page_count INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX local_files_device_sha ON local_files(device_id, sha256);
  