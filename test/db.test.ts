import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it, mock } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Effect, Exit, FileSystem, Layer } from "effect";
import * as Str from "effect/String";
import { Database, type SqlPort } from "../src/core/db.ts";
import { nodeDatabaseLayer } from "./fixtures/node/db.ts";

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
  it("closes the port once when the migrations fail", () => {
    let closed = 0;

    const port: SqlPort = {
      all: () => [],
      run: () => ({ changes: 0 }),
      exec: () => {
        throw new Error("disk I/O error");
      },
      tx: (fn) => fn(),
      close: () => {
        closed += 1;
      },
    };

    return Effect.gen(function* () {
      const exit = yield* opened(Database.layer(Effect.succeed(port)));

      assert.ok(Exit.isFailure(exit));
      assert.equal(closed, 1);
    }).pipe(Effect.runPromise);
  });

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
