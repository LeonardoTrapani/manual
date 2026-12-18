
  -- Whole-plan PDF review files, staged review uploads, and prompt grouping (migration 8).
  CREATE TABLE review_files (
    sha256 TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES documents(id),
    revision INTEGER NOT NULL,
    byte_length INTEGER NOT NULL,
    page_count INTEGER NOT NULL,
    page_width INTEGER NOT NULL,
    page_height INTEGER NOT NULL,
    pages_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX review_files_doc_rev ON review_files(document_id, revision, created_at DESC);

  CREATE TABLE reviews (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('uploading', 'submitted', 'expired')),
    document_id TEXT NOT NULL REFERENCES documents(id),
    session_id TEXT NOT NULL REFERENCES sessions(id),
    revision INTEGER NOT NULL,
    file_sha256 TEXT NOT NULL,
    page_count INTEGER NOT NULL,
    pages_map_json TEXT NOT NULL,
    expected_json TEXT NOT NULL,
    unreadable_json TEXT NOT NULL DEFAULT '[]',
    device_created_at TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    submitted_at INTEGER,
    UNIQUE (device_id, client_id)
  );
  CREATE INDEX reviews_device_doc ON reviews(device_id, document_id, created_at DESC);
  CREATE INDEX reviews_state_updated ON reviews(state, updated_at);

  CREATE TABLE review_pages (
    review_id TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
    page INTEGER NOT NULL,
    client_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    ink_json TEXT,
    image_blob_id TEXT NOT NULL REFERENCES blobs(id),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (review_id, page)
  );

  ALTER TABLE prompts ADD COLUMN review_id TEXT REFERENCES reviews(id);
  ALTER TABLE prompts ADD COLUMN review_page INTEGER;
  CREATE UNIQUE INDEX prompts_review ON prompts(review_id, review_page) WHERE review_id IS NOT NULL;

  ALTER TABLE revisions ADD COLUMN request_hash TEXT;
  CREATE UNIQUE INDEX revisions_request_hash ON revisions(document_id, request_hash) WHERE request_hash IS NOT NULL;
  