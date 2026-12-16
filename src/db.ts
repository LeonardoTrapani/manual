import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { Effect } from "effect";

import { Database, type SqlPort, type SqlValue } from "./core/db.ts";

// The Node SQLite adapter of the SQL port: one WAL database file in the data directory. Writers
// serialize with BEGIN IMMEDIATE, so a second process (the CLI) never interleaves with the service.

const bind = (params: ReadonlyArray<SqlValue>): Array<SQLInputValue> => [...params];

const nodeSql = (raw: DatabaseSync): SqlPort => {
  let depth = 0;

  return {
    // SAFETY: callers name the columns their SELECT returns; SQLite returns exactly those.
    all: <T>(sql: string, ...params: ReadonlyArray<SqlValue>) =>
      raw.prepare(sql).all(...bind(params)) as Array<T>,
    run: (sql, ...params) => raw.prepare(sql).run(...bind(params)),
    exec: (sql) => raw.exec(sql),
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
};

const BUSY_TIMEOUT_MS = 5000;

// Set busy_timeout before journal_mode = WAL: opening a WAL file concurrently across processes
// triggers WAL recovery on the first statement, which fails immediately with SQLITE_BUSY_RECOVERY
// if busy_timeout is still 0.
const SETUP = `PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`;

/**
 * The SQL port over the database file in `dataDir` (created 0700 if needed), not yet migrated. A
 * file that SQLite refuses to set up (damaged, or not a database) is closed before failing.
 */
const nodeSqlPort = (dataDir: string, file: string) =>
  Effect.sync(() => {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });

    return new DatabaseSync(join(dataDir, file), { timeout: BUSY_TIMEOUT_MS });
  }).pipe(
    Effect.tap((raw) =>
      Effect.sync(() => raw.exec(SETUP)).pipe(Effect.onError(() => Effect.sync(() => raw.close()))),
    ),
    Effect.map(nodeSql),
  );

/** The service's database: opened and migrated when the layer builds, closed when it is released. */
export const nodeDatabaseLayer = (dataDir: string, file = "manual.sqlite") =>
  Database.layer(nodeSqlPort(dataDir, file));
