CREATE TABLE schema_version (version INTEGER NOT NULL);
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
  , launch_blocked INTEGER NOT NULL DEFAULT 0, wake_owner TEXT, wake_linked INTEGER NOT NULL DEFAULT 0);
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
  , consumed_at INTEGER, fingerprint TEXT, request_key TEXT, request_namespace TEXT, unconfirmed INTEGER NOT NULL DEFAULT 0, request_target TEXT);
CREATE TABLE connectors (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER,
    -- The installation that claimed the credential, for good.
    installation TEXT,
    -- Replaced at every start of the installation: a copy or an old backup of it is found out.
    fence TEXT,
    one INTEGER NOT NULL DEFAULT 1 CHECK (one = 1)
  );
CREATE TABLE mcp_sessions (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    subscribed INTEGER NOT NULL DEFAULT 0,
    last_used_at INTEGER NOT NULL
  );
CREATE TABLE passkeys (
    id TEXT PRIMARY KEY,
    credential_id TEXT NOT NULL UNIQUE,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL DEFAULT 0,
    transports TEXT NOT NULL DEFAULT '[]',
    device_type TEXT NOT NULL DEFAULT 'singleDevice',
    backed_up INTEGER NOT NULL DEFAULT 0,
    label TEXT NOT NULL DEFAULT 'Passkey',
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
CREATE TABLE recovery_keys (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    key_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    rotated_at INTEGER,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    window_started_at INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER NOT NULL DEFAULT 0
  );
CREATE TABLE passkey_challenges (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('recover')),
    challenge TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    created_at INTEGER NOT NULL
  );
CREATE TABLE browser_sessions (
    token_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
CREATE TABLE oauth_grants (
    id TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    scope TEXT NOT NULL,
    resource TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  );
CREATE TABLE oauth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    scope TEXT NOT NULL,
    resource TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    grant_id TEXT REFERENCES oauth_grants(id),
    created_at INTEGER NOT NULL
  );
CREATE TABLE oauth_access_tokens (
    token_hash TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES oauth_grants(id),
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
CREATE TABLE oauth_refresh_tokens (
    token_hash TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES oauth_grants(id),
    expires_at INTEGER NOT NULL,
    rotated_at INTEGER,
    created_at INTEGER NOT NULL
  );
CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL CHECK (name IN ('device.paired', 'annotation.created', 'document.updated')),
    session_id TEXT,
    document_id TEXT,
    data_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
CREATE TABLE event_state (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    pruned_through_seq INTEGER NOT NULL DEFAULT 0
  );
CREATE TABLE event_subscriptions (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL,
    name TEXT NOT NULL CHECK (name IN ('device.paired', 'annotation.created', 'document.updated')),
    arguments_json TEXT NOT NULL,
    callback_url TEXT NOT NULL,
    secret TEXT NOT NULL,
    previous_secret TEXT,
    previous_secret_until INTEGER,
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
CREATE TABLE event_deliveries (
    subscription_id TEXT NOT NULL REFERENCES event_subscriptions(id) ON DELETE CASCADE,
    event_seq INTEGER NOT NULL,
    event_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'delivering', 'delivered', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    last_status INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (subscription_id, event_seq)
  );
CREATE TABLE event_verifications (
    principal_id TEXT NOT NULL,
    callback_url TEXT NOT NULL,
    verified_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (principal_id, callback_url)
  );
CREATE TABLE file_links (
      token_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('pdf', 'archive', 'backup', 'restore')),
      credential_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      created_at INTEGER NOT NULL
    );
INSERT INTO schema_version (version) VALUES (1);
INSERT INTO schema_version (version) VALUES (2);
INSERT INTO schema_version (version) VALUES (3);
INSERT INTO schema_version (version) VALUES (4);
INSERT INTO schema_version (version) VALUES (5);
INSERT INTO schema_version (version) VALUES (6);
INSERT INTO schema_version (version) VALUES (7);
INSERT INTO credentials (id, kind, name, token_hash, created_at, last_used_at, revoked_at) VALUES ('dev_AUQjw-7Jl_Ml', 'device', 'Nomad test', '64a87cdbb2e5ade9fd6a6f784eaf9f5df7f7f51dc47902c0c1f1aca8e85b014d', 1797425954936, 1797425954958, NULL);
INSERT INTO credentials (id, kind, name, token_hash, created_at, last_used_at, revoked_at) VALUES ('agt_Yg-dXWjOijgb', 'agent', 'test-agent', '47f615816918d952dec8bfa395f991520fdffc6ba0134a8549e791a3c21f101d', 1797425954943, 1797425954962, NULL);
INSERT INTO blobs (id, mime, sha256, width, height, bytes, created_at) VALUES ('blob_6FTGeShfiAUI', 'image/png', 'dfe25f9b1309b4c64d95f358495451897129068aebaf46b5631b654bceb04c7b', 64, 64, x'89504e470d0a1a0a0000000d49484452000000400000004008000000008f022e020000003049444154789cedd1a101000008c3b0fdff34682c20d303629a3a160000007806b2093081f305000000000000000060d407a1e8dc0608b9d80000000049454e44ae426082', 1797425954948);
INSERT INTO blobs (id, mime, sha256, width, height, bytes, created_at) VALUES ('blob_wKNWEm6wYn2A', 'image/png', '0bb8c77216af6dd18c309f7d9cf104324a0719745ce7a395e3582f7f0f29e4e5', 64, 64, x'89504e470d0a1a0a0000000d49484452000000400000004008000000008f022e020000003349444154789cedd1a11100300c0331efbf741b1a5a5f997e0091cf290b00000000000000e01b9097001ba82f0000000060800bc871e8dcb48dd7c00000000049454e44ae426082', 1797425954960);
INSERT INTO sessions (id, project_key, title, thread_id, wake_pending, agent_state, agent_state_at, created_by, created_at, updated_at, launch_blocked, wake_owner, wake_linked) VALUES ('ses_c1xjJjhSR_T7', 'locus', 'Nomad: Locus [ses_c1xjJjhSR_T7]', NULL, 0, NULL, NULL, 'dev_AUQjw-7Jl_Ml', 1797425954948, 1797425954960, 0, NULL, 0);
INSERT INTO page_bindings (device_id, page_key, session_id, created_at) VALUES ('dev_AUQjw-7Jl_Ml', 'pk_v7', 'ses_c1xjJjhSR_T7', 1797425954948);
INSERT INTO page_bindings (device_id, page_key, session_id, created_at) VALUES ('dev_AUQjw-7Jl_Ml', 'pk_v7_doc', 'ses_c1xjJjhSR_T7', 1797425954960);
INSERT INTO documents (id, session_id, title, latest_revision, created_at, updated_at) VALUES ('doc_3qCBrrRFan3G', 'ses_c1xjJjhSR_T7', 'Plan from version 7', 1, 1797425954956, 1797425954956);
INSERT INTO revisions (document_id, revision, base_revision, source_json, note, resolves_json, merged, created_at) VALUES ('doc_3qCBrrRFan3G', 1, NULL, '{"title":"Plan from version 7","sections":[{"id":"one","title":"One","body":"Written before reviews existed."}]}', NULL, '["ann_nUut3l0lrLMy"]', 0, 1797425954956);
INSERT INTO prompts (id, device_id, client_id, request_hash, session_id, kind, document_id, revision, section_id, meta_json, ink_json, image_blob_id, page_blob_id, status, resolved_revision, device_created_at, created_at, seen_at, resolved_at) VALUES ('ann_nUut3l0lrLMy', 'dev_AUQjw-7Jl_Ml', 'v7-note-0001', '3eb5f3b36d381977c806d6b7cbed9b7276a383741e67465e7784278e375f518f', 'ses_c1xjJjhSR_T7', 'page', 'doc_3qCBrrRFan3G', NULL, NULL, '{"page":{"fileKind":"NOTE","page":0},"rect":null,"text":null}', '{"strokes":[[[1,2],[3,4]]]}', 'blob_6FTGeShfiAUI', NULL, 'resolved', 1, NULL, 1797425954948, 1797425954953, 1797425954956);
INSERT INTO prompts (id, device_id, client_id, request_hash, session_id, kind, document_id, revision, section_id, meta_json, ink_json, image_blob_id, page_blob_id, status, resolved_revision, device_created_at, created_at, seen_at, resolved_at) VALUES ('ann_9TEy2rbpbR-2', 'dev_AUQjw-7Jl_Ml', 'v7-note-0002', 'a66648956b1669f06255d13264369828193e1e244f33ad471cab745e15c04f96', 'ses_c1xjJjhSR_T7', 'page', 'doc_3qCBrrRFan3G', 1, 'one', '{"page":{"fileKind":"NOTE","page":1},"rect":null,"text":null}', NULL, 'blob_wKNWEm6wYn2A', NULL, 'received', NULL, NULL, 1797425954960, NULL, NULL);
INSERT INTO deliveries (id, session_id, kind, state, reason, attempts, next_attempt_at, host_result, created_at, updated_at, consumed_at, fingerprint, request_key, request_namespace, unconfirmed, request_target) VALUES ('dlv_x3FpGO3r908O', 'ses_c1xjJjhSR_T7', 'start', 'pending', NULL, 0, 1797425954949, NULL, 1797425954949, 1797425954949, NULL, NULL, 'manual:dlv_x3FpGO3r908O', NULL, 0, NULL);
INSERT INTO events (seq, id, name, session_id, document_id, data_json, created_at) VALUES (1, 'evt_93Zfwkla7tLg', 'device.paired', NULL, NULL, '{"deviceId":"dev_AUQjw-7Jl_Ml","pairedDeviceCount":1}', 1797425954936);
INSERT INTO events (seq, id, name, session_id, document_id, data_json, created_at) VALUES (2, 'evt_aXUraUKBhRE7', 'annotation.created', 'ses_c1xjJjhSR_T7', NULL, '{"annotationId":"ann_nUut3l0lrLMy","deviceId":"dev_AUQjw-7Jl_Ml","documentId":null,"kind":"page","pendingAnnotations":1,"revision":null,"sectionId":null,"sessionId":"ses_c1xjJjhSR_T7"}', 1797425954948);
INSERT INTO events (seq, id, name, session_id, document_id, data_json, created_at) VALUES (3, 'evt_9rstAIuPrTQc', 'document.updated', 'ses_c1xjJjhSR_T7', 'doc_3qCBrrRFan3G', '{"documentId":"doc_3qCBrrRFan3G","merged":false,"resolvedCount":1,"revision":1,"sectionCount":1,"sessionId":"ses_c1xjJjhSR_T7","updatedByCredentialId":"agt_Yg-dXWjOijgb"}', 1797425954956);
INSERT INTO events (seq, id, name, session_id, document_id, data_json, created_at) VALUES (4, 'evt_ujmtA3ZYFRIH', 'annotation.created', 'ses_c1xjJjhSR_T7', 'doc_3qCBrrRFan3G', '{"annotationId":"ann_9TEy2rbpbR-2","deviceId":"dev_AUQjw-7Jl_Ml","documentId":"doc_3qCBrrRFan3G","kind":"page","pendingAnnotations":1,"revision":1,"sectionId":"one","sessionId":"ses_c1xjJjhSR_T7"}', 1797425954960);
INSERT INTO event_state (one, pruned_through_seq) VALUES (1, 0);
CREATE INDEX prompts_session ON prompts(session_id, status);
CREATE INDEX prompts_document ON prompts(document_id);
CREATE INDEX deliveries_state ON deliveries(state, next_attempt_at);
CREATE UNIQUE INDEX sessions_thread ON sessions(thread_id) WHERE thread_id IS NOT NULL;
CREATE UNIQUE INDEX connectors_active ON connectors(one) WHERE revoked_at IS NULL;
CREATE INDEX mcp_sessions_agent ON mcp_sessions(agent_id, last_used_at);
CREATE INDEX oauth_access_tokens_grant ON oauth_access_tokens(grant_id);
CREATE INDEX oauth_refresh_tokens_grant ON oauth_refresh_tokens(grant_id);
CREATE INDEX events_created ON events(created_at);
CREATE INDEX events_name_seq ON events(name, seq);
CREATE INDEX event_subscriptions_principal ON event_subscriptions(principal_id);
CREATE INDEX event_subscriptions_name ON event_subscriptions(name);
CREATE INDEX event_subscriptions_expires ON event_subscriptions(expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX event_deliveries_due ON event_deliveries(state, next_attempt_at);
CREATE INDEX file_links_expires ON file_links(expires_at);
