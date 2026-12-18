// A space's database is its Durable Object's SQLite, used as the platform gives it: `sql.exec` runs
// a statement and `transactionSync` a transaction, which a throw rolls back. Every queue, session and
// document decision is one such transaction, so the database is the only source of truth.
//
// An operation opens one transaction and the helpers it calls write inside it. workerd makes a
// nested `transactionSync` a savepoint, so a helper that has one of its own is still all or nothing.
// Root tests run the same calls on node:sqlite (test/fixtures/sqlite.ts).

import type {
  DurableObjectStorage,
  SqlStorageCursor,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import { Context, Effect, Layer } from "effect";

import { migrate, type Migrations } from "./migrations.ts";

/** A row as SQLite returns it, a BLOB as an ArrayBuffer; a query names its columns: `exec<Row>`. */
export type SqlRow = Record<string, SqlStorageValue>;

/** SQL NULL: a column value of the driver, not a missing TypeScript value. */
export type SqlNull = null;

/** A value a statement binds: a BLOB is given as bytes. */
export type SqlBinding = string | number | SqlNull | Uint8Array;

/** What of a query's cursor a space reads: its rows, one at a time or the rest, or what it wrote. */
type Cursor<T extends SqlRow> = Pick<SqlStorageCursor<T>, "next" | "toArray" | "rowsWritten">;

/** The part of a Durable Object's storage (`DurableObjectStorage`) a space uses. */
export type SpaceSql = Pick<DurableObjectStorage, "transactionSync"> & {
  readonly sql: {
    readonly exec: <T extends SqlRow>(
      query: string,
      ...bindings: ReadonlyArray<SqlBinding>
    ) => Cursor<T>;
  };
};

/** The first row of a query, if any. A cursor reads rows as they are asked for: no further. */
export const first = <T extends SqlRow>(cursor: Pick<Cursor<T>, "next">) => cursor.next().value;

/** The database of the running space. */
export class Database extends Context.Service<Database, SpaceSql>()("manual/core/sql/Database") {
  /** The space's storage, its schema brought up to date first. */
  static readonly make = (storage: SpaceSql, migrations: Migrations) =>
    Effect.sync(() => {
      migrate(storage, migrations);

      return storage;
    });

  /** Migrates when the layer builds, as a space opens: never in the Durable Object's constructor. */
  static readonly layer = (storage: SpaceSql, migrations: Migrations) =>
    Layer.effect(this, this.make(storage, migrations));
}
