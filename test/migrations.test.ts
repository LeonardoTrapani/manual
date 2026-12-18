import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Option } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { sha256 } from "../src/core/ids.ts";
import { migrate } from "../src/core/migrations.ts";
import { numberSubmitted } from "../src/core/reviews.ts";
import { alchemyMigrations } from "./fixtures/alchemyMigrations.ts";
import { MIGRATION_RECORDS, migrationsOf, sqliteStorage } from "./fixtures/sqlite.ts";

/**
 * The migrations of a space: Alchemy's history, adopted from `schema_version` in a database the
 * code before wrote (test/fixtures/workspace-v*.sql, dumped by that code), never running one twice.
 */

const FIXTURES = `${import.meta.dirname}/fixtures`;

/**
 * SHA-256 of each migration as the code before Alchemy's migrations held it (src/core/db.ts
 * `MIGRATIONS`: 1 to 9 at 1aea2e7, 10 to 13 at the PDF release 461e884, 14 at its review fixes
 * fc13716, 15 at c96ba77 as it ran, its numbering interpolated): deployed spaces ran exactly these,
 * so the files never change.
 */
const DEPLOYED: ReadonlyArray<readonly [string, string]> = [
  ["0001_core.sql", "256760e6ce9365a1d62c0da47aa226bf44b382affc2dc6d5af6635e509eeca31"],
  ["0002_delivery_reads.sql", "1a9e2a877ca4ac8514e0f7bc6f54a368d894058dca3dd2179a8108de5b79b8b3"],
  [
    "0003_wake_request_keys.sql",
    "67436e72235a789015ad62e934371672f129ed8c80623e81fb12cba33a60c56a",
  ],
  ["0004_launch_blocked.sql", "a659479fa9bfb5b2a37ddf64c3d3cb5cdf2491f51f8652a2574ac49cf97fb8fe"],
  ["0005_connectors.sql", "32236174bffb9a0b37b7096334fd48cbca98d270eded90a36a454ffc8eb14e6b"],
  ["0006_passkeys_oauth.sql", "49ed4abeee0f61b69d08d5c4052a6c5e3ea1db06ad0bb47aaded9c27b7461ef0"],
  ["0007_events.sql", "278e4e2e3955a9e9e466a3e8b9004ca62bf3c4553d487fceecad5d41bf86bb52"],
  ["0008_reviews.sql", "1352017041ee8f851875d7726e4a37d0188ea6aced05653f8dcbf2269c4f5cca"],
  [
    "0009_revoke_retired_oauth_grants.sql",
    "a2222c14380c40af843a232c8ced591d7621ff6a0aec65c9d36a523565672ab7",
  ],
  ["0010_ink_composites.sql", "661481d81197d078624d4cf3fd0016fd9769fe4eabe546204df5ae69fce65986"],
  ["0011_pdf_documents.sql", "deb7b674cfe5da460a62a193f5fc0879035567bf93db69242b719936f7d23fca"],
  ["0012_pdf_reviews.sql", "6ccd21317c783c173517abac7c7b6528cb1789345283f018b103aff014f967ab"],
  [
    "0013_pairing_failures_plugin_versions.sql",
    "b837063af3abd48a77816db956a1682bdcc6e3c1587163de8c453e20f71c496f",
  ],
  [
    "0014_reviews_unseen_erasures.sql",
    "6dc70cdce82c308b2fbc2fca12d68c87a5a8dcf6a6831d0254dd178197c7b6fd",
  ],
  [
    "0015_review_submission_order.sql",
    "21735595c234afcaf49caa5c457ed8c3ed70fc9a726676a6e28455c7076cb86c",
  ],
];

const HISTORY = "__alchemy_migrations";

/** Dumps of databases as the code before Alchemy's migrations left them. */
const DUMPS = await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    return {
      "workspace-v7.sql": yield* fs.readFileString(`${FIXTURES}/workspace-v7.sql`),
      "workspace-v9.sql": yield* fs.readFileString(`${FIXTURES}/workspace-v9.sql`),
      "workspace-v13.sql": yield* fs.readFileString(`${FIXTURES}/workspace-v13.sql`),
      "workspace-v14.sql": yield* fs.readFileString(`${FIXTURES}/workspace-v14.sql`),
      "workspace-v15.sql": yield* fs.readFileString(`${FIXTURES}/workspace-v15.sql`),
    };
  }).pipe(Effect.provide(NodeServices.layer)),
);

/** A database as the code before left it, from a dump of it. */
const databaseOf = (fixture: keyof typeof DUMPS) => {
  const raw = new DatabaseSync(":memory:");

  raw.exec(DUMPS[fixture]);

  return raw;
};

/**
 * Tables a space creates as it runs, not with a migration (r2Blobs.ts, backup.ts). file_links is one
 * of them before migration 11, which makes it if it is not there and rebuilds it.
 */
const AT_RUNTIME = "tbl_name <> 'r2_objects' AND tbl_name NOT LIKE 'restore!_staged!_%' ESCAPE '!'";

/** The same, before migration 11. */
const AT_RUNTIME_BEFORE_PDF = `${AT_RUNTIME} AND tbl_name <> 'file_links'`;

/** The schema, Alchemy's history aside. */
const schemaOf = (raw: DatabaseSync) =>
  raw
    .prepare(
      `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name <> '${HISTORY}' ORDER BY type, name`,
    )
    .all();

/** The schema the migrations make. */
const migratedSchemaOf = (raw: DatabaseSync, runtime = AT_RUNTIME) =>
  raw
    .prepare(
      `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name <> '${HISTORY}' AND ${runtime} ORDER BY type, name`,
    )
    .all();

/** Every row of every table, Alchemy's history aside. */
const dataOf = (raw: DatabaseSync) =>
  Arr.map(
    raw
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite!_%' ESCAPE '!' AND name <> '${HISTORY}' ORDER BY name`,
      )
      .all(),
    ({ name }) => [name, raw.prepare(`SELECT * FROM "${String(name)}" ORDER BY rowid`).all()],
  );

/**
 * The rows of every table `before` had, each with the columns it had: a later migration may add a
 * column or a table, never change or lose what was there.
 */
const keptOf = (raw: DatabaseSync, before: DatabaseSync) =>
  Arr.map(
    before
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite!_%' ESCAPE '!' AND name NOT IN ('${HISTORY}', 'schema_version') ORDER BY name`,
      )
      .all(),
    ({ name }) => {
      const columns = Arr.map(
        before.prepare(`PRAGMA table_info("${String(name)}")`).all(),
        (column) => `"${String(column.name)}"`,
      );

      return [
        name,
        raw
          .prepare(`SELECT ${Arr.join(columns, ", ")} FROM "${String(name)}" ORDER BY rowid`)
          .all(),
      ];
    },
  );

/** SQLite's schema cookie: it changes with any change to the schema. */
const cookieOf = (raw: DatabaseSync) => raw.prepare("PRAGMA schema_version").get()?.schema_version;

const changesOf = (raw: DatabaseSync) => raw.prepare("SELECT total_changes() AS n").get()?.n;

const historyOf = (raw: DatabaseSync) =>
  Arr.map(
    raw.prepare(`SELECT name, hash, applied_at FROM "${HISTORY}" ORDER BY id`).all(),
    ({ name, hash, applied_at }) => ({ name, hash, applied: applied_at !== null }),
  );

const versionsOf = (raw: DatabaseSync) =>
  Arr.map(
    raw.prepare("SELECT version FROM schema_version ORDER BY version").all(),
    ({ version }) => version,
  );

/** The files deployed before the PDF release: what workspace-v9.sql ran. */
const NINE = Arr.take(MIGRATION_RECORDS, 9);

/** The files deployed with the PDF release, before Alchemy's migrations: what workspace-v13.sql ran. */
const THIRTEEN = Arr.take(MIGRATION_RECORDS, 13);

/** The files deployed with the PDF review fixes, before Alchemy's migrations: what workspace-v14.sql ran. */
const FOURTEEN = Arr.take(MIGRATION_RECORDS, 14);

/** The files deployed with c96ba77, before Alchemy's migrations: what workspace-v15.sql ran. */
const FIFTEEN = Arr.take(MIGRATION_RECORDS, 15);

/** Each submitted review by its place in the order they were submitted in, and the counter. */
const submissionOf = (raw: DatabaseSync) => ({
  reviews: Arr.map(
    raw
      .prepare(
        "SELECT client_id, submitted_seq FROM reviews WHERE state = 'submitted' ORDER BY submitted_seq",
      )
      .all(),
    ({ client_id, submitted_seq }) => [client_id, submitted_seq],
  ),
  last: raw.prepare("SELECT last FROM review_sequence").get()?.last,
});

const recorded = (records: typeof MIGRATION_RECORDS) =>
  Arr.map(records, ({ name, hash }) => ({ name, hash, applied: true }));

const RECORDED = recorded(MIGRATION_RECORDS);

/** Versions 1 to `count`, as `schema_version` lists them. */
const upTo = (count: number) => Arr.range(1, count);

/** Opens the database as a space does. */
const open = (raw: DatabaseSync, records = MIGRATION_RECORDS) => {
  const storage = sqliteStorage(raw);

  migrate(storage, alchemyMigrations(storage, records));
};

describe("migrations", () => {
  it("adopts a version 9 database as it is: no migration runs, and opening it again writes nothing", () => {
    const raw = databaseOf("workspace-v9.sql");
    const schema = schemaOf(raw);
    const data = dataOf(raw);

    open(raw, NINE);

    assert.deepEqual(historyOf(raw), recorded(NINE));
    assert.deepEqual(schemaOf(raw), schema, "no migration's DDL ran");
    assert.deepEqual(dataOf(raw), data, "no row changed, schema_version included");
    assert.deepEqual(versionsOf(raw), upTo(9));

    const cookie = cookieOf(raw);
    const changes = changesOf(raw);

    open(raw, NINE);

    assert.equal(cookieOf(raw), cookie, "no DDL on the second open");
    assert.equal(changesOf(raw), changes, "no write on the second open");
    assert.deepEqual(historyOf(raw), recorded(NINE));

    // Files added since run once, after the nine it adopted.
    open(raw);

    assert.deepEqual(historyOf(raw), RECORDED);
    assert.deepEqual(versionsOf(raw), upTo(MIGRATION_RECORDS.length));
  });

  it("upgrades a version 9 database to the PDF release: adopts 1 to 9, runs 10 to 13 once, keeps every row", () => {
    const before = databaseOf("workspace-v9.sql");
    const raw = databaseOf("workspace-v9.sql");

    open(raw, THIRTEEN);

    assert.deepEqual(historyOf(raw), recorded(THIRTEEN));
    assert.deepEqual(versionsOf(raw), upTo(13));
    assert.deepEqual(keptOf(raw, before), keptOf(before, before), "every row as it was");

    const cookie = cookieOf(raw);
    const changes = changesOf(raw);

    open(raw, THIRTEEN);

    assert.equal(cookieOf(raw), cookie, "no DDL on the second open");
    assert.equal(changesOf(raw), changes, "no write on the second open");
  });

  it("adopts a version 13 database of the PDF release as it is: nothing runs, nothing is written twice", () => {
    const raw = databaseOf("workspace-v13.sql");
    const schema = schemaOf(raw);
    const data = dataOf(raw);

    open(raw, THIRTEEN);

    assert.deepEqual(historyOf(raw), recorded(THIRTEEN));
    assert.deepEqual(schemaOf(raw), schema, "no migration's DDL ran");
    assert.deepEqual(dataOf(raw), data, "no row changed, schema_version included");
    assert.deepEqual(versionsOf(raw), upTo(13));

    const cookie = cookieOf(raw);
    const changes = changesOf(raw);

    open(raw, THIRTEEN);

    assert.equal(cookieOf(raw), cookie, "no DDL on a later open");
    assert.equal(changesOf(raw), changes, "no write on a later open");
    assert.deepEqual(historyOf(raw), recorded(THIRTEEN));
  });

  it("upgrades a version 13 database to the review fixes: adopts 1 to 13 and runs only 14, once", () => {
    const before = databaseOf("workspace-v13.sql");
    const raw = databaseOf("workspace-v13.sql");

    open(raw, FOURTEEN);

    assert.deepEqual(historyOf(raw), recorded(FOURTEEN));
    assert.deepEqual(versionsOf(raw), upTo(14));
    assert.deepEqual(
      Arr.filter(schemaOf(raw), ({ name }) => name !== "reviews_unseen_erasures"),
      schemaOf(before),
      "nothing of version 13's schema changed",
    );
    assert.equal(
      schemaOf(raw).length,
      schemaOf(before).length + 1,
      "only migration 14's index is new",
    );
    assert.deepEqual(keptOf(raw, before), keptOf(before, before), "every row as it was");

    const cookie = cookieOf(raw);
    const changes = changesOf(raw);

    // Running 14 again would fail: its index is there.
    open(raw, FOURTEEN);

    assert.equal(cookieOf(raw), cookie, "no DDL on a later open");
    assert.equal(changesOf(raw), changes, "no write on a later open");
    assert.deepEqual(historyOf(raw), recorded(FOURTEEN));
  });

  it("adopts a version 14 database of the review fixes as it is: nothing runs, nothing is written twice", () => {
    const raw = databaseOf("workspace-v14.sql");
    const schema = schemaOf(raw);
    const data = dataOf(raw);

    open(raw, FOURTEEN);

    assert.deepEqual(historyOf(raw), recorded(FOURTEEN));
    assert.deepEqual(schemaOf(raw), schema, "no migration's DDL ran");
    assert.deepEqual(dataOf(raw), data, "no row changed, schema_version included");
    assert.deepEqual(versionsOf(raw), upTo(14));

    const cookie = cookieOf(raw);
    const changes = changesOf(raw);

    open(raw, FOURTEEN);

    assert.equal(cookieOf(raw), cookie, "no DDL on the second open");
    assert.equal(changesOf(raw), changes, "no write on the second open");
    assert.deepEqual(historyOf(raw), recorded(FOURTEEN));
  });

  it("upgrades a version 14 database to c96ba77: adopts 1 to 14, runs only 15, once, numbering the reviews as submitted", () => {
    const before = databaseOf("workspace-v14.sql");
    const raw = databaseOf("workspace-v14.sql");

    open(raw);

    assert.deepEqual(historyOf(raw), RECORDED);
    assert.deepEqual(versionsOf(raw), upTo(15));
    assert.deepEqual(
      Arr.filter(schemaOf(raw), ({ name }) => name !== "reviews" && name !== "review_sequence"),
      Arr.filter(schemaOf(before), ({ name }) => name !== "reviews"),
      "nothing but reviews' new column and the counter",
    );
    assert.deepEqual(keptOf(raw, before), keptOf(before, before), "every row as it was");

    // As c96ba77 numbers them: the submitted reviews in the order of their submission, 1, 2, 3…
    const submitted = Arr.map(
      before
        .prepare(
          "SELECT client_id FROM reviews WHERE state = 'submitted' ORDER BY submitted_at, rowid",
        )
        .all(),
      ({ client_id }) => client_id,
    );

    assert.ok(submitted.length > 1);
    assert.deepEqual(submissionOf(raw), {
      reviews: Arr.map(submitted, (clientId, index) => [clientId, index + 1]),
      last: submitted.length,
    });

    const cookie = cookieOf(raw);
    const changes = changesOf(raw);

    // Running 15 again would fail: the column is there.
    open(raw);

    assert.equal(cookieOf(raw), cookie, "no DDL on a later open");
    assert.equal(changesOf(raw), changes, "no write on a later open");
    assert.deepEqual(historyOf(raw), RECORDED);
  });

  it("adopts a version 15 database of c96ba77 as it is: nothing runs, nothing is written twice", () => {
    const raw = databaseOf("workspace-v15.sql");
    const schema = schemaOf(raw);
    const data = dataOf(raw);
    const submission = submissionOf(raw);

    // It holds reviews sent in another order than begun.
    assert.deepEqual(
      Arr.filter(submission.reviews, ([clientId]) =>
        Str.startsWith("v15-begun-")(String(clientId)),
      ),
      [
        ["v15-begun-second", 4],
        ["v15-begun-first", 5],
      ],
    );

    open(raw);

    assert.deepEqual(historyOf(raw), recorded(FIFTEEN));
    assert.deepEqual(schemaOf(raw), schema, "no migration's DDL ran");
    assert.deepEqual(dataOf(raw), data, "no row changed, schema_version included");
    assert.deepEqual(versionsOf(raw), upTo(15));
    assert.deepEqual(submissionOf(raw), submission);

    const cookie = cookieOf(raw);
    const changes = changesOf(raw);

    open(raw);

    assert.equal(cookieOf(raw), cookie, "no DDL on the second open");
    assert.equal(changesOf(raw), changes, "no write on the second open");
    assert.deepEqual(historyOf(raw), RECORDED);
  });

  it("holds in migration 15 the numbering the restore of a backup uses too", () => {
    const fifteen = Arr.findFirst(MIGRATION_RECORDS, ({ name }) => Str.startsWith("0015_")(name));

    assert.ok(
      Option.exists(fifteen, ({ sql }) =>
        Str.includes(numberSubmitted("submitted_seq IS NULL", "submitted_at, rowid"))(sql),
      ),
    );
  });

  it("brings a version 7, 9, 13, 14 or 15 database to the schema of a new space", () => {
    const fresh = new DatabaseSync(":memory:");

    open(fresh);

    for (const fixture of [
      "workspace-v7.sql",
      "workspace-v9.sql",
      "workspace-v13.sql",
      "workspace-v14.sql",
      "workspace-v15.sql",
    ] as const) {
      const raw = databaseOf(fixture);

      open(raw);

      assert.deepEqual(migratedSchemaOf(raw), migratedSchemaOf(fresh), fixture);
      assert.deepEqual(historyOf(raw), RECORDED, fixture);
      assert.deepEqual(versionsOf(raw), versionsOf(fresh), fixture);
    }
  });

  it("upgrades a version 7 database to the PDF release and keeps every row", () => {
    const before = databaseOf("workspace-v7.sql");
    const raw = databaseOf("workspace-v7.sql");

    open(raw, THIRTEEN);

    assert.deepEqual(historyOf(raw), recorded(THIRTEEN));
    assert.deepEqual(keptOf(raw, before), keptOf(before, before));
  });

  it("upgrades a version 7 database: adopts 1 to 7, runs 8 and 9 once, and lists them in schema_version", () => {
    const raw = databaseOf("workspace-v7.sql");
    const notes = raw.prepare("SELECT id, status FROM prompts ORDER BY id").all();

    open(raw, NINE);
    open(raw, NINE);

    assert.deepEqual(historyOf(raw), recorded(NINE));
    assert.deepEqual(versionsOf(raw), upTo(9));
    assert.deepEqual(raw.prepare("SELECT id, status FROM prompts ORDER BY id").all(), notes);

    const fresh = new DatabaseSync(":memory:");

    open(fresh, NINE);

    assert.deepEqual(
      migratedSchemaOf(raw, AT_RUNTIME_BEFORE_PDF),
      migratedSchemaOf(fresh, AT_RUNTIME_BEFORE_PDF),
      "a new space's schema",
    );
    assert.deepEqual(historyOf(fresh), recorded(NINE));
    assert.deepEqual(versionsOf(fresh), upTo(9));

    // Every file, those added since included: the same schema as a new space's.
    const latest = new DatabaseSync(":memory:");

    open(raw);
    open(latest);

    assert.deepEqual(migratedSchemaOf(raw), migratedSchemaOf(latest));
    assert.deepEqual(historyOf(raw), RECORDED);
    assert.deepEqual(versionsOf(latest), upTo(MIGRATION_RECORDS.length));
  });

  it("leaves a database as it was when a migration fails, and upgrades it on the next open", () => {
    const raw = databaseOf("workspace-v7.sql");
    const schema = schemaOf(raw);
    const data = dataOf(raw);
    const cookie = cookieOf(raw);

    // Migration 8 fails after its own DDL ran.
    const failing = Arr.map(MIGRATION_RECORDS, (record) =>
      record.name === "0008_reviews.sql"
        ? { ...record, statements: [...record.statements, "INSERT INTO no_such_table VALUES (1)"] }
        : record,
    );

    assert.throws(() => open(raw, failing), /Failed to apply SQL migration/u);

    assert.deepEqual(schemaOf(raw), schema);
    assert.deepEqual(dataOf(raw), data);
    assert.equal(cookieOf(raw), cookie);
    assert.equal(
      raw.prepare(`SELECT 1 FROM sqlite_master WHERE name = '${HISTORY}'`).get(),
      undefined,
      "no history adopted",
    );

    open(raw);

    assert.deepEqual(historyOf(raw), RECORDED);
    assert.deepEqual(versionsOf(raw), upTo(MIGRATION_RECORDS.length));
  });

  it("adopts a version newer code ran once its file is here, and never runs it", () => {
    const raw = new DatabaseSync(":memory:");

    open(raw);

    // Newer code ran the next migration, one this code has no file for.
    const version = MIGRATION_RECORDS.length + 1;

    raw.exec(
      `CREATE TABLE later (id TEXT); INSERT INTO schema_version (version) VALUES (${version})`,
    );

    open(raw);

    assert.deepEqual(historyOf(raw), RECORDED);

    const sql = "CREATE TABLE later (id TEXT);";

    const next = {
      name: `${Str.padStart(4, "0")(String(version))}_later.sql`,
      hash: sha256(sql),
      createdAtMillis: undefined,
      sql,
      statements: [sql],
    };

    // Running it again would fail: the table is there.
    open(raw, [...MIGRATION_RECORDS, next]);

    assert.deepEqual(historyOf(raw), [
      ...RECORDED,
      { name: next.name, hash: next.hash, applied: true },
    ]);
    assert.deepEqual(versionsOf(raw), upTo(version));
  });

  it("refuses to adopt files that are not numbered 1, 2, 3…", () => {
    const raw = databaseOf("workspace-v7.sql");
    const [one, two, ...rest] = MIGRATION_RECORDS;

    assert.ok(one !== undefined && two !== undefined);
    assert.throws(() => open(raw, [two, one, ...rest]), RangeError);
    assert.deepEqual(versionsOf(raw), upTo(7));
  });

  it("numbers its files 1, 2, 3… once each, and keeps every deployed one as it was", () => {
    const names = Arr.map(MIGRATION_RECORDS, ({ name }) => name);

    assert.ok(
      Arr.every(names, (name) => /^\d{4}_[a-z0-9_]+\.sql$/u.test(name)),
      Arr.join(names, ", "),
    );
    assert.deepEqual(
      Arr.map(names, (name) => Number.parseInt(name, 10)),
      Arr.range(1, names.length),
      "unique and contiguous",
    );
    assert.deepEqual(
      Arr.map(Arr.take(MIGRATION_RECORDS, DEPLOYED.length), ({ name, hash }) => [name, hash]),
      DEPLOYED,
    );
  });

  it("applies the files of a new space with Alchemy's applier, inside the transaction that opens it", () => {
    const raw = new DatabaseSync(":memory:");
    const storage = sqliteStorage(raw);
    const migrations = migrationsOf(storage);
    const inTransaction: Array<boolean> = [];

    migrate(storage, {
      records: migrations.records,
      apply: () => {
        inTransaction.push(raw.isTransaction);
        migrations.apply();
      },
    });

    assert.deepEqual(inTransaction, [true]);
    assert.deepEqual(historyOf(raw), RECORDED);
  });
});
