
  -- Passkeys (WebAuthn credentials) for this workspace.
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
  -- Single active recovery key digest for this workspace, with persisted rate-limit state.
  CREATE TABLE recovery_keys (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    key_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    rotated_at INTEGER,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    window_started_at INTEGER NOT NULL DEFAULT 0,
    locked_until INTEGER NOT NULL DEFAULT 0
  );
  -- Short-lived single-use WebAuthn challenges scoped to this workspace (recovery registration).
  CREATE TABLE passkey_challenges (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('recover')),
    challenge TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    created_at INTEGER NOT NULL
  );
  -- Short-lived browser sessions for consent and workspace status pages.
  CREATE TABLE browser_sessions (
    token_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER
  );
  -- OAuth 2.1 grants: one per approved authorization. Revoking a grant stops all its tokens.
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
  -- Single-use 60 s authorization codes (only SHA-256 digest stored).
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
  -- Short-lived (1 h) OAuth access tokens (only SHA-256 digest stored).
  CREATE TABLE oauth_access_tokens (
    token_hash TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES oauth_grants(id),
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX oauth_access_tokens_grant ON oauth_access_tokens(grant_id);
  -- Rotating OAuth refresh tokens (only SHA-256 digest stored); rotated_at detects replay.
  CREATE TABLE oauth_refresh_tokens (
    token_hash TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL REFERENCES oauth_grants(id),
    expires_at INTEGER NOT NULL,
    rotated_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX oauth_refresh_tokens_grant ON oauth_refresh_tokens(grant_id);
  