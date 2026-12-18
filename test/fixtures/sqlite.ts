// A space's storage on node:sqlite, for tests that run the core outside workerd: `sql.exec` and
// `transactionSync` as a Durable Object gives them, refusing what it refuses, and its migrations
// applied by Alchemy's own runtime applier (what Cloudflare.SqlMigrations' `apply()` runs).

import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { NodeServices } from "@effect/platform-node";
import { readMigrationRecords } from "@alchemy.run/sql/Migrations";
import { Duration, Effect, FileSystem, Layer, Path, Predicate, Schedule, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";

import { Database, type SpaceSql, type SqlBinding, type SqlRow } from "../../src/core/sql.ts";
import { alchemyMigrations } from "./alchemyMigrations.ts";

/** What a Durable Object refuses through `sql.exec`; Alchemy reads a table's columns with a PRAGMA it allows. */
const REFUSED = /^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA(?!\s+table_info\b))\b/iu;

/** A Durable Object returns a BLOB as an ArrayBuffer of its own, and every integer as a number. */
const column = (value: SQLOutputValue) => {
  if (Predicate.isUint8Array(value)) {
    return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  }

  return Predicate.isBigInt(value) ? Number(value) : value;
};

/** The rows of one statement, read one at a time as a Durable Object's cursor reads them. */
export const cursor = <T extends SqlRow>(
  rows: ReadonlyArray<T>,
  rowsWritten: number,
  read: (row: T) => void,
) => {
  let next = 0;

  const take = (): IteratorResult<T, undefined> => {
    const row = rows[next];

    if (row === undefined) return { done: true, value: undefined };

    next += 1;
    read(row);

    return { done: false, value: row };
  };

  const rest = () => {
    const unread = rows.slice(next);

    next = rows.length;
    Arr.forEach(unread, read);

    return unread;
  };

  return { next: take, toArray: rest, rowsWritten };
};

/**
 * The storage of a space over `raw`. A transaction inside another is a savepoint, as workerd makes it;
 * the outer one takes the write lock at once, so processes that share the file never interleave.
 * `read` sees every row as a caller reads it.
 */
export const sqliteStorage = (
  raw: DatabaseSync,
  read: (query: string, row: SqlRow) => void = () => undefined,
): SpaceSql => ({
  sql: {
    exec: <T extends SqlRow>(query: string, ...values: ReadonlyArray<SqlBinding>) => {
      if (REFUSED.test(query)) throw new Error(`Durable Object SQL refuses: ${query}`);

      const statement = raw.prepare(query);

      if (statement.columns().length > 0) {
        const rows: ReadonlyArray<SqlRow> = Arr.map(statement.all(...values), (row) =>
          Rec.map(row, column),
        );

        // SAFETY: the caller names the columns its SELECT returns, as with workerd's own `exec<T>`.
        return cursor(rows as ReadonlyArray<T>, 0, (row) => read(query, row));
      }

      // Several statements (a migration file) run as one script, as workerd runs them.
      if (values.length === 0) {
        raw.exec(query);

        return cursor<T>(
          [],
          Number(raw.prepare("SELECT changes() AS n").get()?.n ?? 0),
          () => undefined,
        );
      }

      return cursor<T>([], Number(statement.run(...values).changes), () => undefined);
    },
  },
  transactionSync: <T>(closure: () => T): T => {
    const nested = raw.isTransaction;

    raw.exec(nested ? "SAVEPOINT tx" : "BEGIN IMMEDIATE");

    try {
      const result = closure();

      raw.exec(nested ? "RELEASE tx" : "COMMIT");

      return result;
    } catch (cause) {
      raw.exec(nested ? "ROLLBACK TO tx; RELEASE tx" : "ROLLBACK");
      throw cause;
    }
  },
});

/** The space's migration files, read as Alchemy reads them at deploy. */
export const MIGRATION_RECORDS = await Effect.runPromise(
  readMigrationRecords(`${import.meta.dirname}/../../src/core/migrations`).pipe(
    Effect.provide(NodeServices.layer),
  ),
);

/** The space's migrations on `storage`. */
export const migrationsOf = (storage: SpaceSql) => alchemyMigrations(storage, MIGRATION_RECORDS);

/** A new space's storage in memory. */
export const memoryStorage = () => sqliteStorage(new DatabaseSync(":memory:"));

/** A new space's storage in memory and its migrations, as a SpaceHost takes them. */
export const memorySpace = () => {
  const storage = memoryStorage();

  return { storage, migrations: migrationsOf(storage) };
};

/** The database of a space on `storage`, migrated when the layer builds. */
export const sqliteDatabaseLayer = (storage: SpaceSql) =>
  Database.layer(storage, migrationsOf(storage));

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

/** A database file that several processes may open at once, closed when the scope closes. */
const openFile = (file: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(file, { timeout: BUSY_TIMEOUT_MS })).pipe(
      Effect.tap(configureConnection),
    ),
    (raw) => Effect.sync(() => raw.close()),
  );

/**
 * The database of a space kept in `dataDir` (created 0700 if needed), as the tests' Node service
 * and its restarts share it: migrated when the layer builds, closed when it is released.
 */
export const nodeDatabaseLayer = (dataDir: string, file = "manual.sqlite") =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      yield* fs.makeDirectory(dataDir, { recursive: true, mode: 0o700 });

      const raw = yield* openFile(path.join(dataDir, file));

      return sqliteDatabaseLayer(sqliteStorage(raw));
    }),
  ).pipe(Layer.provide(NodeServices.layer));
