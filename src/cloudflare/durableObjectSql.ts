// The SQL port over a Durable Object's SQLite storage. Only the ports and their tests live here:
// hosting Manual in a Worker (bindings, routing to the object, R2 for blobs) is a later step.
//
// Durable Objects refuse BEGIN/COMMIT through `sql.exec`; a transaction is `transactionSync`, and a
// throw inside it rolls it back, which is the contract the store already relies on.

import { Effect } from "effect";

import { Database, type SqlPort, type SqlRow, type SqlValue } from "../core/db.ts";

/** The part of `DurableObjectState.storage` Manual uses. */
export interface DurableObjectStorageLike {
  readonly sql: {
    exec: (
      query: string,
      ...bindings: ReadonlyArray<SqlValue>
    ) => {
      toArray: () => Array<SqlRow>;
      readonly rowsWritten: number;
    };
  };
  transactionSync: <T>(closure: () => T) => T;
}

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
    // SAFETY: callers name the columns their SELECT returns; SQLite returns exactly those.
    all: <T>(sql: string, ...params: ReadonlyArray<SqlValue>) =>
      storage.sql.exec(sql, ...params).toArray() as Array<T>,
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
