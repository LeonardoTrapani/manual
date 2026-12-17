import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { NodeServices } from "@effect/platform-node";
import { Duration, Effect, FileSystem, Layer, Path, Predicate, Schedule, Schema } from "effect";

import { Database, type SqlPort, type SqlValue } from "../../../src/core/db.ts";

// The Node SQLite adapter of the SQL port: one WAL database file in the data directory. Writers
// serialize with BEGIN IMMEDIATE, so a second connection never interleaves with the service.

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

/** Primary SQLite result code for SQLITE_BUSY (including extended codes like BUSY_RECOVERY). */
const SQLITE_BUSY = 5;

const isSqliteBusy = (cause: unknown): boolean =>
  Predicate.isObject(cause) &&
  "errcode" in cause &&
  Predicate.isNumber(cause.errcode) &&
  (cause.errcode & 0xff) === SQLITE_BUSY;

const WAL_RETRY = Schedule.min([
  Schedule.exponential(Duration.millis(10), 2),
  Schedule.spaced(Duration.millis(100)),
]).pipe(Schedule.jittered, Schedule.upTo({ duration: Duration.millis(BUSY_TIMEOUT_MS) }));

class SqliteSetupError extends Schema.TaggedError<
  SqliteSetupError,
  { readonly brand: unique symbol }
>()("SqliteSetupError", {
  busy: Schema.Boolean,
  message: Schema.String,
}) {}

const errorMessage = (cause: unknown): string =>
  Predicate.isError(cause) ? cause.message : String(cause);

// Set busy_timeout before journal_mode = WAL: opening a WAL file concurrently across processes
// triggers WAL recovery on the first statement, and switching a brand-new 0-byte file into WAL
// mode across concurrent processes can return SQLITE_BUSY immediately (SHARED->EXCLUSIVE deadlock
// detection ignores busy_timeout), so retry the WAL switch on SQLITE_BUSY for a bounded window.
const configureConnection = (raw: DatabaseSync) =>
  Effect.gen(function* () {
    yield* Effect.sync(() => raw.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`));
    yield* Effect.try({
      try: () => raw.exec("PRAGMA journal_mode = WAL;"),
      catch: (cause) =>
        SqliteSetupError.make({ busy: isSqliteBusy(cause), message: errorMessage(cause) }),
    }).pipe(Effect.retry({ schedule: WAL_RETRY, while: (error) => error.busy }), Effect.orDie);
    yield* Effect.sync(() => raw.exec("PRAGMA foreign_keys = ON;"));
  }).pipe(Effect.onError(() => Effect.sync(() => raw.close())));

/**
 * The SQL port over a database file, not yet migrated. A file that SQLite refuses to set up
 * (damaged, or not a database) is closed before failing.
 */
const nodeSqlPort = (file: string) =>
  Effect.sync(() => new DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS })).pipe(
    Effect.tap(configureConnection),
    Effect.map(nodeSql),
  );

/**
 * The service's database in `dataDir` (created 0700 if needed): opened and migrated when the layer
 * builds, closed when it is released.
 */
export const nodeDatabaseLayer = (dataDir: string, file = "manual.sqlite") =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      yield* fs.makeDirectory(dataDir, { recursive: true, mode: 0o700 });

      return Database.layer(nodeSqlPort(path.join(dataDir, file)));
    }),
  ).pipe(Layer.provide(NodeServices.layer));
