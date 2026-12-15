import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

type Row = Record<string, SQLInputValue>;

const MIGRATIONS: readonly string[] = [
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
];

export interface Db {
  readonly raw: DatabaseSync;
  all<T = Row>(sql: string, ...params: SQLInputValue[]): T[];
  get<T = Row>(sql: string, ...params: SQLInputValue[]): T | undefined;
  run(sql: string, ...params: SQLInputValue[]): { changes: number | bigint };
  /** Runs `fn` inside BEGIN IMMEDIATE so concurrent writers serialize. */
  tx<T>(fn: () => T): T;
  close(): void;
}

export const openDb = (dataDir: string): Db => {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const raw = new DatabaseSync(join(dataDir, "manual.sqlite"));
  raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  raw.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)");

  const current =
    (raw.prepare("SELECT max(version) AS v FROM schema_version").get()?.v as number | null) ?? 0;

  for (let i = current; i < MIGRATIONS.length; i++) {
    raw.exec("BEGIN IMMEDIATE");

    try {
      raw.exec(MIGRATIONS[i]!);
      raw.prepare("INSERT INTO schema_version (version) VALUES (?)").run(i + 1);
      raw.exec("COMMIT");
    } catch (e) {
      raw.exec("ROLLBACK");
      throw e;
    }
  }

  let depth = 0;

  const db: Db = {
    raw,
    all: <T>(sql: string, ...params: SQLInputValue[]) => raw.prepare(sql).all(...params) as T[],
    get: <T>(sql: string, ...params: SQLInputValue[]) =>
      raw.prepare(sql).get(...params) as T | undefined,
    run: (sql, ...params) => raw.prepare(sql).run(...params),
    tx: (fn) => {
      if (depth > 0) return fn();
      raw.exec("BEGIN IMMEDIATE");
      depth++;

      try {
        const out = fn();
        raw.exec("COMMIT");

        return out;
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      } finally {
        depth--;
      }
    },
    close: () => raw.close(),
  };

  return db;
};
