
  CREATE TABLE credentials (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('device', 'agent')),
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  );
  CREATE TABLE pairing_codes (
    code_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE blobs (
    id TEXT PRIMARY KEY,
    mime TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    width INTEGER,
    height INTEGER,
    bytes BLOB NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    project_key TEXT NOT NULL,
    title TEXT NOT NULL,
    thread_id TEXT,
    wake_pending INTEGER NOT NULL DEFAULT 0,
    agent_state TEXT,
    agent_state_at INTEGER,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE page_bindings (
    device_id TEXT NOT NULL,
    page_key TEXT NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (device_id, page_key)
  );
  CREATE TABLE documents (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    title TEXT NOT NULL,
    latest_revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE revisions (
    document_id TEXT NOT NULL REFERENCES documents(id),
    revision INTEGER NOT NULL,
    base_revision INTEGER,
    source_json TEXT NOT NULL,
    note TEXT,
    resolves_json TEXT NOT NULL DEFAULT '[]',
    merged INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (document_id, revision)
  );
  CREATE TABLE renders (
    document_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    section_id TEXT NOT NULL,
    blob_id TEXT NOT NULL REFERENCES blobs(id),
    PRIMARY KEY (document_id, revision, section_id)
  );
  CREATE TABLE prompts (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    kind TEXT NOT NULL CHECK (kind IN ('page', 'lasso')),
    document_id TEXT,
    revision INTEGER,
    section_id TEXT,
    meta_json TEXT NOT NULL,
    ink_json TEXT,
    image_blob_id TEXT NOT NULL REFERENCES blobs(id),
    page_blob_id TEXT REFERENCES blobs(id),
    status TEXT NOT NULL CHECK (status IN ('received', 'delivered', 'seen', 'resolved')),
    resolved_revision INTEGER,
    device_created_at TEXT,
    created_at INTEGER NOT NULL,
    seen_at INTEGER,
    resolved_at INTEGER,
    UNIQUE (device_id, client_id)
  );
  CREATE INDEX prompts_session ON prompts(session_id, status);
  CREATE INDEX prompts_document ON prompts(document_id);
  CREATE TABLE deliveries (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id),
    kind TEXT NOT NULL CHECK (kind IN ('start', 'send')),
    state TEXT NOT NULL CHECK (state IN ('pending', 'dispatching', 'held', 'sent', 'failed')),
    reason TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    host_result TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX deliveries_state ON deliveries(state, next_attempt_at);
  