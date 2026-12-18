import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it, mock } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Effect, Exit, FileSystem, Layer, Option } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { ManualConfig } from "../src/core/config.ts";
import { Database, first, type SpaceSql, type SqlBinding, type SqlRow } from "../src/core/sql.ts";
import { Repository } from "../src/core/store.ts";
import { SetupEnvironment, SetupTools } from "../src/onboarding/mcp.ts";
import { publishSampleOnce } from "../src/onboarding/sample.ts";
import { memoryStorage, nodeDatabaseLayer, sqliteDatabaseLayer } from "./fixtures/sqlite.ts";

/** A database that opens but cannot be used is closed, not left to the garbage collector. */

/** Builds the layer, releases it, and says how both went. */
const opened = <E>(layer: Layer.Layer<Database, E>) =>
  layer.pipe(Layer.build, Effect.asVoid, Effect.scoped, Effect.exit);

/** Runs `program` in a throwaway data directory, counting the SQLite handles it closes. */
const inDataDir = <A, E>(
  program: (dataDir: string, closed: () => number) => Effect.Effect<A, E, FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "manual-db-" });

    const close = yield* Effect.acquireRelease(
      Effect.sync(() => mock.method(DatabaseSync.prototype, "close")),
      (method) => Effect.sync(() => method.mock.restore()),
    );

    return yield* program(dataDir, () => close.mock.callCount());
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise);

describe("opening the database", () => {
  it("closes the file once when its migrations fail, and leaves it as it was", () =>
    inDataDir((dataDir, closed) =>
      Effect.gen(function* () {
        const file = `${dataDir}/manual.sqlite`;
        const conflicting = new DatabaseSync(file);

        // A table the first migration creates, already there: the migration fails.
        conflicting.exec("CREATE TABLE credentials (id TEXT PRIMARY KEY)");
        conflicting.close();

        const before = closed();
        const exit = yield* opened(nodeDatabaseLayer(dataDir));
        const closes = closed() - before;
        const after = new DatabaseSync(file, { readOnly: true });
        const tables = after.prepare("SELECT name FROM sqlite_master ORDER BY name").all();

        after.close();

        assert.ok(Exit.isFailure(exit));
        assert.equal(closes, 1);
        assert.deepEqual(
          Arr.map(tables, ({ name }) => name),
          ["credentials", "sqlite_autoindex_credentials_1"],
        );
      }),
    ));

  it("closes the file when SQLite refuses to set it up, and leaves it as it was", () =>
    inDataDir((dataDir, closed) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = `${dataDir}/manual.sqlite`;
        const text = Str.repeat(40)("This is not a SQLite database. ");

        yield* fs.writeFileString(file, text);

        const exit = yield* opened(nodeDatabaseLayer(dataDir));
        const after = yield* fs.readFileString(file);

        assert.ok(Exit.isFailure(exit));
        assert.equal(closed(), 1);
        assert.equal(after, text);
      }),
    ));

  it("closes a healthy database once, when it is released", () =>
    inDataDir((dataDir, closed) =>
      Effect.gen(function* () {
        const exit = yield* opened(nodeDatabaseLayer(dataDir));

        assert.ok(Exit.isSuccess(exit));
        assert.equal(closed(), 1);
      }),
    ));
});

const count = (storage: SpaceSql, table: string) =>
  first(storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`))?.n;

describe("transactions", () => {
  it("make a transaction inside another a savepoint: its failure undoes it alone", () =>
    Effect.gen(function* () {
      const storage = memoryStorage();

      yield* Layer.build(sqliteDatabaseLayer(storage));

      const insert = (hash: string) =>
        storage.sql.exec(
          "INSERT INTO pairing_codes (code_hash, expires_at, created_at) VALUES (?, 1, 1)",
          hash,
        );

      storage.transactionSync(() => {
        insert("outer");

        assert.throws(() =>
          storage.transactionSync(() => {
            insert("inner");
            throw new Error("abort the inner one");
          }),
        );
      });

      assert.deepEqual(
        Arr.map(storage.sql.exec("SELECT code_hash FROM pairing_codes").toArray(), (row) =>
          String(row.code_hash),
        ),
        ["outer"],
      );
    }).pipe(Effect.scoped, Effect.runPromise));

  it("publish the sample whole or not at all: a failure midway leaves no row of it", () => {
    const storage = memoryStorage();
    let failing = true;

    // The revision of the sample cannot be written, after its session and document were.
    const faulty: SpaceSql = {
      transactionSync: storage.transactionSync,
      sql: {
        exec: <T extends SqlRow>(query: string, ...bindings: ReadonlyArray<SqlBinding>) => {
          if (failing && Str.includes("INSERT INTO revisions")(query)) {
            throw new Error("synthetic storage failure");
          }

          return storage.sql.exec<T>(query, ...bindings);
        },
      },
    };

    const config = Layer.succeed(ManualConfig, {
      publicBaseUrl: Option.none(),
      projects: [{ key: "notes", label: "Notes" }],
    });

    return Effect.gen(function* () {
      const db = yield* Database;
      const store = yield* Repository;

      assert.throws(() => publishSampleOnce(db, store), /synthetic storage failure/u);
      assert.deepEqual(
        Arr.map(["sessions", "documents", "revisions", "events"], (table) => count(storage, table)),
        [0, 0, 0, 0],
      );

      failing = false;
      publishSampleOnce(db, store);
      publishSampleOnce(db, store);

      assert.deepEqual(
        Arr.map(["sessions", "documents", "revisions"], (table) => count(storage, table)),
        [1, 1, 1],
      );
    }).pipe(
      Effect.provide(
        Repository.layer.pipe(
          Layer.provideMerge(sqliteDatabaseLayer(faulty)),
          Layer.provide(config),
        ),
      ),
      Effect.runPromise,
    );
  });

  it("issue a pairing code with the sweep of expired ones: a failed issue sweeps nothing", () => {
    const storage = memoryStorage();
    let failing = true;

    // The new code cannot be written, after the expired ones were deleted.
    const faulty: SpaceSql = {
      transactionSync: storage.transactionSync,
      sql: {
        exec: <T extends SqlRow>(query: string, ...bindings: ReadonlyArray<SqlBinding>) => {
          if (failing && Str.includes("INSERT INTO pairing_codes")(query)) {
            throw new Error("synthetic storage failure");
          }

          return storage.sql.exec<T>(query, ...bindings);
        },
      },
    };

    const config = Layer.succeed(ManualConfig, {
      publicBaseUrl: Option.none(),
      projects: [{ key: "notes", label: "Notes" }],
    });

    const setup = Effect.gen(function* () {
      const tools = yield* SetupTools;

      const call = tools.dispatch("manual_setup", Option.none(), {
        agentId: "agent",
        baseUrl: "http://127.0.0.1",
      });

      return yield* Option.getOrElse(call, () => Effect.die("manual_setup is not answered"));
    });

    return Effect.gen(function* () {
      storage.sql.exec(
        "INSERT INTO pairing_codes (code_hash, expires_at, created_at) VALUES ('expired', 1, 1)",
      );

      const failed = yield* Effect.exit(setup);

      assert.ok(Exit.isFailure(failed));
      assert.deepEqual(
        Arr.map(storage.sql.exec("SELECT code_hash FROM pairing_codes").toArray(), (row) =>
          String(row.code_hash),
        ),
        ["expired"],
      );

      failing = false;
      yield* setup;

      assert.equal(count(storage, "pairing_codes WHERE code_hash = 'expired'"), 0);
      assert.equal(count(storage, "pairing_codes"), 1);
    }).pipe(
      Effect.provide(
        SetupTools.layer.pipe(
          Layer.provideMerge(Repository.layer),
          Layer.provideMerge(sqliteDatabaseLayer(faulty)),
          Layer.provide(config),
          Layer.provide(
            SetupEnvironment.localLayer({ publicBaseUrl: Option.none(), pluginUrl: Option.none() }),
          ),
        ),
      ),
      Effect.runPromise,
    );
  });
});
