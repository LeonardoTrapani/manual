import { Effect, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import type { DurableObjectStorageLike } from "manual/src/cloudflare/durableObjectSql.ts";
import type { Db } from "manual/src/core/db.ts";
import { attempt } from "manual/src/core/errors.ts";

import { SpaceSettings } from "../settings.ts";
import { SpaceId } from "../spaceId.ts";

const StoredSpace = Schema.Struct({ id: SpaceId, settings: Schema.fromJsonString(SpaceSettings) });

export type StoredSpace = typeof StoredSpace.Type;

/**
 * Who this Durable Object is, if an operator ever created it. Reading writes nothing, so a made-up
 * space id leaves no storage behind.
 */
export const readSpace = (storage: DurableObjectStorageLike) =>
  Effect.gen(function* () {
    const tables = yield* attempt(() =>
      storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'space'").toArray(),
    );

    if (tables.length === 0) return Option.none<StoredSpace>();

    const rows = yield* attempt(() =>
      storage.sql.exec("SELECT id, settings FROM space LIMIT 1").toArray(),
    );

    return yield* Effect.transposeOption(
      Option.map(Arr.head(rows), Schema.decodeUnknownEffect(StoredSpace)),
    );
  });

const encodeSpace = Schema.encodeEffect(StoredSpace);

const putSpace = (
  { sql }: DurableObjectStorageLike,
  { id, settings }: typeof StoredSpace.Encoded,
) => {
  sql.exec(
    "CREATE TABLE IF NOT EXISTS space (one INTEGER PRIMARY KEY CHECK (one = 1), id TEXT NOT NULL, settings TEXT NOT NULL)",
  );
  sql.exec("INSERT OR REPLACE INTO space (one, id, settings) VALUES (1, ?, ?)", id, settings);
};

export const writeSpace = (storage: DurableObjectStorageLike, space: StoredSpace) =>
  Effect.flatMap(encodeSpace(space), (row) =>
    attempt(() => storage.transactionSync(() => putSpace(storage, row))),
  );

/** Writes the space and what `also` writes in `db`, the same storage: both, or neither. */
export const writeSpaceWith = <A>(
  storage: DurableObjectStorageLike,
  db: Db,
  space: StoredSpace,
  also: () => A,
) =>
  Effect.flatMap(encodeSpace(space), (row) =>
    attempt(() =>
      db.tx(() => {
        putSpace(storage, row);

        return also();
      }),
    ),
  );
