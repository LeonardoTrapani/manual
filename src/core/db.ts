// The SQL port. Every queue, session and document decision is a transaction on it, so the database
// is the only source of truth: a restart, another process or a Durable Object reads the same rows.
// The interface is synchronous on purpose: node:sqlite (src/db.ts) and Durable Object storage
// (src/cloudflare/durableObjectSql.ts) both run statements and transactions synchronously.

import { Context, Effect, Layer } from "effect";
import * as Arr from "effect/Array";

/** SQL NULL: a column value of the driver, not a missing TypeScript value. */
export type SqlNull = null;

/** A value SQLite binds or returns. */
export type SqlValue = SqlNull | number | bigint | string | Uint8Array;

/** A row as the driver returns it, before the caller names its columns. */
export interface SqlRow {
  readonly [column: string]: SqlValue;
}

/** What a platform implements: statements, transactions and closing. */
export interface SqlPort {
  all<T = SqlRow>(sql: string, ...params: ReadonlyArray<SqlValue>): Array<T>;
  run(sql: string, ...params: ReadonlyArray<SqlValue>): { readonly changes: number | bigint };
  /** Runs one or more statements without parameters (schema migrations). */
  exec(sql: string): void;
  /** Runs `fn` as one transaction (nested calls join the outer one); a throw rolls it back. */
  tx<T>(fn: () => T): T;
  close(): void;
}

/** The port plus `get`, the first row of a query, which the store reads rows with. */
const withRowLookup = (port: SqlPort) => ({
  all: <T = SqlRow>(sql: string, ...params: ReadonlyArray<SqlValue>) => port.all<T>(sql, ...params),
  get: <T = SqlRow>(sql: string, ...params: ReadonlyArray<SqlValue>) =>
    port.all<T>(sql, ...params)[0],
  run: (sql: string, ...params: ReadonlyArray<SqlValue>) => port.run(sql, ...params),
  exec: (sql: string) => port.exec(sql),
  tx: <T>(fn: () => T) => port.tx(fn),
  close: () => port.close(),
});

export type Db = ReturnType<typeof withRowLookup>;

/** The open database of the running service. */
export class Database extends Context.Service<Database, Db>()("manual/core/db/Database") {
  /** Opens the port with `open`, brings its schema up to date, and closes it with the scope. */
  static readonly make = (open: Effect.Effect<SqlPort>) =>
    Effect.gen(function* () {
      // Registered before the migrations: a database that cannot be brought up to date is closed too.
      const port = yield* Effect.acquireRelease(open, (opened) =>
        Effect.sync(() => opened.close()),
      );

      const db = withRowLookup(port);

      yield* Effect.sync(() => migrate(db));

      return db;
    });

  static readonly layer = (open: Effect.Effect<SqlPort>) => Layer.effect(this, this.make(open));
}

/** Gives the submitted reviews `which` picks places after every number given before, in `order`. */
const numberSubmitted = (which: string, order: string) => `
  UPDATE reviews SET submitted_seq = numbered.seq
    FROM (SELECT rowid AS rid,
                 (SELECT last FROM review_sequence) + row_number() OVER (ORDER BY ${order}) AS seq
            FROM reviews WHERE state = 'submitted' AND ${which}) AS numbered
   WHERE reviews.rowid = numbered.rid;
  UPDATE review_sequence SET last = max(last, (SELECT coalesce(max(submitted_seq), 0) FROM reviews));
`;

/**
 * Numbers the submitted reviews that have no place in the submission order yet (all of them once,
 * at the migration), in the order they were submitted, after every number given before.
 */
const NUMBER_SUBMITTED_REVIEWS = numberSubmitted("submitted_seq IS NULL", "submitted_at, rowid");

/**
 * Numbers the reviews a restore just wrote, the only ones in a workspace that was empty, after every
 * number given before. A backup that keeps each review's place gives back its order exactly; one
 * from before it kept them leaves `submitted_seq` empty, and the times of submission decide.
 */
export const NUMBER_RESTORED_REVIEWS = numberSubmitted(
  "1",
  "submitted_seq IS NULL, submitted_seq, submitted_at, rowid",
);

const MIGRATIONS: ReadonlyArray<string> = [
  `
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
  `,
  `
  -- Set when the agent reads the session's notes while this delivery is in flight.
  ALTER TABLE deliveries ADD COLUMN consumed_at INTEGER;
  -- Host thread state observed right before the send (evidence for crash reconciliation).
  ALTER TABLE deliveries ADD COLUMN fingerprint TEXT;
  -- One session per host thread: wake-ups for a thread are never split.
  CREATE UNIQUE INDEX sessions_thread ON sessions(thread_id) WHERE thread_id IS NOT NULL;
  `,
  `
  -- T3 MCP clientRequestId of this wake-up: the same key on every retry, across restarts.
  ALTER TABLE deliveries ADD COLUMN request_key TEXT;
  -- Receipt namespace (the OAuth credential) of the latest write attempt. T3 deduplicates a
  -- clientRequestId only within one namespace, so a replay is safe only under the same one.
  ALTER TABLE deliveries ADD COLUMN request_namespace TEXT;
  -- 1 while a write may have reached T3 without a confirmed result.
  ALTER TABLE deliveries ADD COLUMN unconfirmed INTEGER NOT NULL DEFAULT 0;
  UPDATE deliveries SET request_key = 'manual:' || id WHERE request_key IS NULL;
  UPDATE deliveries SET unconfirmed = 1 WHERE state = 'dispatching';
  `,
  `
  -- 1 when a launch for this session may have created a T3 thread Manual could not identify:
  -- its notes are kept, but no further launch is made for it until \`manual recover\`.
  ALTER TABLE sessions ADD COLUMN launch_blocked INTEGER NOT NULL DEFAULT 0;
  -- T3 target of the latest write attempt (project id for a launch, thread id for a send):
  -- a replay of the same clientRequestId never goes anywhere else.
  ALTER TABLE deliveries ADD COLUMN request_target TEXT;
  UPDATE sessions SET launch_blocked = 1
   WHERE thread_id IS NULL
     AND EXISTS (SELECT 1 FROM deliveries d WHERE d.session_id = sessions.id AND d.state = 'failed'
                 AND (d.reason = 'delivery_unconfirmed' OR d.unconfirmed = 1));
  `,
  `
  -- The connector of a Manual Cloud space: the one authority that wakes threads for it. Its
  -- credential opens the connector routes only, so it is not in the credentials table.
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
  CREATE UNIQUE INDEX connectors_active ON connectors(one) WHERE revoked_at IS NULL;
  -- The installation that was allowed to write to a host for this session: its thread, if any, is
  -- known to that installation alone.
  ALTER TABLE sessions ADD COLUMN wake_owner TEXT;
  ALTER TABLE sessions ADD COLUMN wake_linked INTEGER NOT NULL DEFAULT 0;
  -- MCP sessions, only of the clients that asked for events (docs/EVENTS.md).
  CREATE TABLE mcp_sessions (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    subscribed INTEGER NOT NULL DEFAULT 0,
    last_used_at INTEGER NOT NULL
  );
  CREATE INDEX mcp_sessions_agent ON mcp_sessions(agent_id, last_used_at);
  `,
  `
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
  `,
  `
  -- Durable event log, webhook subscriptions, delivery queue and verification cache (docs/EVENTS.md).
  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL CHECK (name IN ('device.paired', 'annotation.created', 'document.updated')),
    session_id TEXT,
    document_id TEXT,
    data_json TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX events_created ON events(created_at);
  CREATE INDEX events_name_seq ON events(name, seq);

  CREATE TABLE event_state (
    one INTEGER PRIMARY KEY CHECK (one = 1),
    pruned_through_seq INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO event_state (one, pruned_through_seq) VALUES (1, 0);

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
  CREATE INDEX event_subscriptions_principal ON event_subscriptions(principal_id);
  CREATE INDEX event_subscriptions_name ON event_subscriptions(name);
  CREATE INDEX event_subscriptions_expires ON event_subscriptions(expires_at) WHERE expires_at IS NOT NULL;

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
  CREATE INDEX event_deliveries_due ON event_deliveries(state, next_attempt_at);

  CREATE TABLE event_verifications (
    principal_id TEXT NOT NULL,
    callback_url TEXT NOT NULL,
    verified_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (principal_id, callback_url)
  );
  `,
  `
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
  `,
  // Grants of the retired OAuth server (`grt_…` ids; Better Auth shadow grants have plain
  // alphanumeric ids) are revoked, not deleted: their tokens no longer authenticate, and nothing
  // keyed on them (event subscriptions, inbox, file links) may stay live.
  `
  UPDATE oauth_grants SET revoked_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
   WHERE id LIKE 'grt!_%' ESCAPE '!' AND revoked_at IS NULL;
  `,
  // A page image with the tablet's strokes drawn over it for the agent, cached by what it is made of
  // (src/mcp/inkComposites.ts), and what a note's image and ink are, to compare review pages.
  `
  CREATE TABLE ink_composites (
    key TEXT PRIMARY KEY,
    blob_id TEXT NOT NULL REFERENCES blobs(id),
    created_at INTEGER NOT NULL
  );
  ALTER TABLE prompts ADD COLUMN content_sha256 TEXT;
  `,
  // PDF documents: what a document is, and the bytes of each PDF revision as they were uploaded, in
  // pieces (src/core/pdfs.ts). File links learn the pdf-upload kind: their table is rebuilt with the
  // wider check, rows kept (it is created outside the migrations, by src/files/links.ts).
  `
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
  `,
  // Reviews of PDFs: the pages a tablet says were erased since its earlier review, and the PDFs only
  // a tablet has, known by their digest (src/core/store.ts localDocument).
  `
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
  `,
  // 13: pairing failures persist (a restart or an evicted Durable Object no longer forgets them),
  // and each device's last reported plugin version (X-Manual-Plugin-Version).
  `
  CREATE TABLE pairing_failures (at INTEGER NOT NULL);
  CREATE INDEX pairing_failures_at ON pairing_failures(at);
  ALTER TABLE credentials ADD COLUMN plugin_version TEXT;
  ALTER TABLE credentials ADD COLUMN plugin_version_at INTEGER;
  `,
  // 14: reviews that only say which pages were erased are unread until an agent reads them
  // (src/core/reviews.ts UNSEEN_ERASURES), so the inbox and unread counts look them up.
  `
  CREATE INDEX reviews_unseen_erasures ON reviews(session_id)
    WHERE state = 'submitted' AND expected_json = '[]' AND cleared_json != '[]' AND erasures_seen_at IS NULL;
  `,
  // 15: the order reviews were submitted in (src/core/reviews.ts SUBMITTED_SEQUENCE), from a
  // counter that only grows: the inbox tells of an erasure submitted after the last one it told of,
  // whichever was begun first.
  `
  ALTER TABLE reviews ADD COLUMN submitted_seq INTEGER;
  CREATE TABLE review_sequence (one INTEGER PRIMARY KEY CHECK (one = 1), last INTEGER NOT NULL);
  INSERT INTO review_sequence (one, last) VALUES (1, 0);
  ${NUMBER_SUBMITTED_REVIEWS}
  `,
];

interface VersionRow {
  readonly version: number | bigint;
}

/** Applies every migration the database has not seen, each in its own transaction. */
const migrate = (db: Db): void => {
  db.tx(() => {
    db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");
  });

  const applied = new Set(
    Arr.map(db.all<VersionRow>("SELECT version FROM schema_version"), (row) => Number(row.version)),
  );

  Arr.forEach(MIGRATIONS, (statements, index) => {
    const version = index + 1;

    if (applied.has(version)) return;

    db.tx(() => {
      if (db.get("SELECT 1 FROM schema_version WHERE version = ?", version) !== undefined) return;

      db.exec(statements);
      db.run("INSERT INTO schema_version (version) VALUES (?)", version);
    });
  });
};
