
  ALTER TABLE documents ADD COLUMN kind TEXT NOT NULL DEFAULT 'plan' CHECK (kind IN ('plan', 'pdf', 'local'));
  CREATE TABLE pdf_files (
    document_id TEXT NOT NULL REFERENCES documents(id),
    revision INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    byte_length INTEGER NOT NULL,
    page_count INTEGER,
    filename TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (document_id, revision)
  );
  CREATE TABLE pdf_chunks (
    document_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    part INTEGER NOT NULL,
    blob_id TEXT NOT NULL REFERENCES blobs(id),
    PRIMARY KEY (document_id, revision, part)
  );
  CREATE TABLE IF NOT EXISTS file_links (
    token_hash TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('pdf', 'archive', 'backup', 'restore')),
    credential_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE file_links_next (
    token_hash TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('pdf', 'archive', 'backup', 'restore', 'pdf-upload')),
    credential_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    created_at INTEGER NOT NULL
  );
  INSERT INTO file_links_next (token_hash, kind, credential_id, payload_json, expires_at, used_at, created_at)
    SELECT token_hash, kind, credential_id, payload_json, expires_at, used_at, created_at FROM file_links;
  DROP TABLE file_links;
  ALTER TABLE file_links_next RENAME TO file_links;
  CREATE INDEX file_links_expires ON file_links(expires_at);
  