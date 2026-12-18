
  CREATE TABLE ink_composites (
    key TEXT PRIMARY KEY,
    blob_id TEXT NOT NULL REFERENCES blobs(id),
    created_at INTEGER NOT NULL
  );
  ALTER TABLE prompts ADD COLUMN content_sha256 TEXT;
  