import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Schema } from "effect";
import * as Arr from "effect/Array";
import { MIGRATION_RECORDS } from "manual/test/fixtures/sqlite.ts";

import { decoded, request } from "./fixtures/clients.ts";
import { run } from "./fixtures/stack.ts";
import { workerdSql } from "./fixtures/workerd.ts";

/**
 * What a space's migrations rely on in a real Durable Object (workerd.sql.ts): a transaction inside
 * another is a savepoint, and Alchemy's applier runs synchronously inside the transaction a space
 * opens with, so adopting the history of before and applying the files commit together or not at all.
 */

const Values = Schema.Array(Schema.Struct({ v: Schema.String }));

const Nested = Schema.Struct({ caught: Values, thrown: Values });

const History = Schema.Array(Schema.Tuple([Schema.String, Schema.String]));

const Versions = Schema.Array(Schema.Int);

const Fresh = Schema.Struct({ history: History, versions: Versions });

const V9 = Schema.Struct({
  history: History,
  schemaKept: Schema.Boolean,
  again: History,
  versions: Versions,
});

const V13 = Schema.Struct({
  history: History,
  schemaKept: Schema.Boolean,
  dataKept: Schema.Boolean,
  again: History,
  keptAgain: Schema.Boolean,
  versions: Versions,
});

const V13To14 = Schema.Struct({
  history: History,
  added: Schema.Array(Schema.String),
  schemaKept: Schema.Boolean,
  dataKept: Schema.Boolean,
  again: History,
  keptAgain: Schema.Boolean,
  versions: Versions,
});

const V14To15 = Schema.Struct({
  history: History,
  numbered: Schema.Array(Schema.Tuple([Schema.String, Schema.Int])),
  bySubmission: Schema.Array(Schema.String),
  keptAgain: Schema.Boolean,
  versions: Versions,
});

const V7 = Schema.Struct({
  failed: Schema.NullOr(Schema.String),
  schemaKept: Schema.Boolean,
  tables: Schema.Array(Schema.String),
  history: History,
  versions: Versions,
});

const RECORDED = Arr.map(MIGRATION_RECORDS, ({ name, hash }) => [name, hash]);

const ALL = Arr.range(1, MIGRATION_RECORDS.length);

/** The files deployed before Alchemy's migrations, which the version 9 database ran. */
const NINE = Arr.take(RECORDED, 9);

describe("Durable Object SQLite", () => {
  it("nests transactions as savepoints, and opens spaces atomically with Alchemy's applier", () =>
    run(
      Effect.gen(function* () {
        const url = yield* workerdSql;

        const scenario = <S extends Schema.Top & Schema.Decoder<unknown>>(
          path: string,
          schema: S,
        ) => Effect.flatMap(request(`${url}${path}`), (answer) => decoded(answer, schema));

        const utf16 = yield* scenario(
          "/utf16",
          Schema.Array(Schema.Tuple([Schema.Int, Schema.Int])),
        );

        assert.deepEqual(
          Arr.map(utf16, ([, sql]) => sql),
          Arr.map(utf16, ([javascript]) => javascript),
          "the store's SQL counts text in UTF-16 units, as JavaScript does",
        );
        assert.deepEqual(
          Arr.map(utf16, ([javascript]) => javascript),
          [0, 3, 2, 2, 6, 40, 3, 4, 20_003],
        );

        const nested = yield* scenario("/nested", Nested);

        assert.deepEqual(nested.caught, [{ v: "outer" }], "the failed inner one alone undone");
        assert.deepEqual(nested.thrown, [], "a committed inner one undone with its outer one");

        const fresh = yield* scenario("/fresh", Fresh);

        assert.deepEqual(fresh.history, RECORDED);
        assert.deepEqual(fresh.versions, ALL);

        const v9 = yield* scenario("/v9", V9);

        assert.deepEqual(v9.history, NINE);
        assert.ok(v9.schemaKept, "no migration ran on a version 9 database");
        assert.deepEqual(v9.again, RECORDED, "files added since ran on the next open");
        assert.deepEqual(v9.versions, ALL);

        const v13 = yield* scenario("/v13", V13);
        const thirteen = Arr.take(RECORDED, 13);

        assert.deepEqual(v13.history, thirteen, "1 to 13 adopted");
        assert.ok(v13.schemaKept && v13.dataKept, "no migration ran on a version 13 database");
        assert.deepEqual(v13.again, thirteen);
        assert.ok(v13.keptAgain, "the second open wrote nothing");
        assert.deepEqual(v13.versions, Arr.range(1, 13));

        const fourteenFiles = Arr.take(RECORDED, 14);
        const v13to14 = yield* scenario("/v13to14", V13To14);

        assert.deepEqual(v13to14.history, fourteenFiles, "1 to 13 adopted, 14 recorded");
        assert.deepEqual(v13to14.added, ["reviews_unseen_erasures"], "only migration 14 ran");
        assert.ok(v13to14.schemaKept && v13to14.dataKept, "version 13's schema and rows kept");
        assert.deepEqual(v13to14.again, fourteenFiles);
        assert.ok(v13to14.keptAgain, "the second open ran nothing and wrote nothing");
        assert.deepEqual(v13to14.versions, Arr.range(1, 14));

        const v14 = yield* scenario("/v14", V13);

        assert.deepEqual(v14.history, fourteenFiles, "1 to 14 adopted");
        assert.ok(v14.schemaKept && v14.dataKept, "no migration ran on a version 14 database");
        assert.deepEqual(v14.again, fourteenFiles);
        assert.ok(v14.keptAgain, "the second open wrote nothing");
        assert.deepEqual(v14.versions, Arr.range(1, 14));

        const v14to15 = yield* scenario("/v14to15", V14To15);

        assert.deepEqual(v14to15.history, RECORDED, "1 to 14 adopted, 15 recorded");
        assert.ok(v14to15.bySubmission.length > 1);
        assert.deepEqual(
          v14to15.numbered,
          Arr.map(v14to15.bySubmission, (clientId, index) => [clientId, index + 1]),
          "the submitted reviews numbered as they were submitted",
        );
        assert.ok(v14to15.keptAgain, "the second open ran nothing and wrote nothing");
        assert.deepEqual(v14to15.versions, ALL);

        const v15 = yield* scenario("/v15", V13);

        assert.deepEqual(v15.history, RECORDED, "1 to 15 adopted");
        assert.ok(v15.schemaKept && v15.dataKept, "no migration ran on a version 15 database");
        assert.deepEqual(v15.again, RECORDED);
        assert.ok(v15.keptAgain, "the second open wrote nothing");
        assert.deepEqual(v15.versions, ALL);

        const v7 = yield* scenario("/v7", V7);

        assert.match(v7.failed ?? "", /Failed to apply SQL migration/u);
        assert.ok(v7.schemaKept, "the failed upgrade left the schema as it was");
        assert.deepEqual(v7.tables, [], "neither history nor migration 8 was left behind");
        assert.deepEqual(v7.history, RECORDED);
        assert.deepEqual(v7.versions, ALL);
      }),
    ));
});
