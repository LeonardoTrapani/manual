// The SQL port over a Durable Object's SQLite storage. Only the ports and their tests live here:
// the Worker that hosts them (bindings, routing to the object, provisioning) is apps/cloud.
//
// Durable Objects refuse BEGIN/COMMIT through `sql.exec`; a transaction is `transactionSync`, and a
// throw inside it rolls it back, which is the contract the store already relies on.

import { Effect, Predicate } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";

import { Database, type SqlPort, type SqlRow, type SqlValue } from "../core/db.ts";

/** The part of `DurableObjectState.storage` Manual uses. */
export interface DurableObjectStorageLike {
  readonly sql: {
    exec: (
      query: string,
      ...bindings: ReadonlyArray<SqlValue>
    ) => {
      /** Durable Objects return a BLOB as an ArrayBuffer. */
      toArray: () => Array<Readonly<Record<string, SqlValue | ArrayBuffer>>>;
      readonly rowsWritten: number;
    };
  };
  transactionSync: <T>(closure: () => T) => T;
}

const isScalar = (value: SqlValue | ArrayBuffer) =>
  Predicate.isNull(value) ||
  Predicate.isString(value) ||
  Predicate.isNumber(value) ||
  Predicate.isBigInt(value);

const columnOf = (value: SqlValue | ArrayBuffer): SqlValue =>
  isScalar(value) || Predicate.isUint8Array(value) ? value : new Uint8Array(value);

const durableObjectSql = (storage: DurableObjectStorageLike): SqlPort => {
  let depth = 0;

  const nested = <T>(fn: () => T) => {
    depth += 1;

    try {
      return fn();
    } finally {
      depth -= 1;
    }
  };

  return {
    all: <T>(sql: string, ...params: ReadonlyArray<SqlValue>) => {
      const rows: Array<SqlRow> = Arr.map(storage.sql.exec(sql, ...params).toArray(), (row) =>
        Rec.map(row, columnOf),
      );

      // SAFETY: callers name the columns their SELECT returns; SQLite returns exactly those.
      return rows as Array<T>;
    },
    run: (sql, ...params) => ({ changes: storage.sql.exec(sql, ...params).rowsWritten }),
    exec: (sql) => {
      storage.sql.exec(sql);
    },
    tx: (fn) => (depth > 0 ? fn() : storage.transactionSync(() => nested(fn))),
    // The storage belongs to the Durable Object and outlives this port.
    close: () => undefined,
  };
};

/** The service's database in a Durable Object: migrated when the layer builds. */
export const durableObjectDatabaseLayer = (storage: DurableObjectStorageLike) =>
  Database.layer(Effect.sync(() => durableObjectSql(storage)));
