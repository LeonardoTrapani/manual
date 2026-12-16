import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { Clock, Effect, Result, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import { ChildProcess } from "effect/process";
import * as Str from "effect/String";
import { Database } from "../src/core/db.ts";
import { canonicalJson } from "../src/core/ids.ts";
import { WorkspaceBackup } from "../src/files/backup.ts";
import { inWorker, workerHost } from "./fixtures/worker.ts";
import { readZipIndependent } from "./fixtures/zipRead.ts";

/**
 * A workspace with more text than one archive entry may hold (10 MiB) backs up into an archive that
 * restores whole, and its size estimate counts that text.
 */

const REVISIONS = 12;

const MIB = 1024 * 1024;

/** About 1 MiB of document text: 20 sections near their 50,000-character limit. */
const source = (revision: number) =>
  canonicalJson({
    title: `Long document ${revision}`,
    sections: Arr.makeBy(20, (index) => ({
      id: `section-${index}`,
      title: `Section ${index}`,
      body: `${revision}:${index} ${Str.repeat(1800)("lorem ipsum dolor sit amet ")}`,
    })),
  });

const seed = Effect.gen(function* () {
  const db = yield* Database;
  const now = yield* Clock.currentTimeMillis;

  db.run(
    "INSERT INTO sessions (id, project_key, title, created_by, created_at, updated_at) VALUES ('ses_long', 'locus', 'Long', 'agent', ?, ?)",
    now,
    now,
  );
  db.run(
    "INSERT INTO documents (id, session_id, title, latest_revision, created_at, updated_at) VALUES ('doc_long', 'ses_long', 'Long', ?, ?, ?)",
    REVISIONS,
    now,
    now,
  );

  Arr.forEach(Arr.range(1, REVISIONS), (revision) =>
    db.run(
      `INSERT INTO revisions (document_id, revision, base_revision, source_json, note, resolves_json, merged, created_at)
       VALUES ('doc_long', ?, NULL, ?, NULL, '[]', 0, ?)`,
      revision,
      source(revision),
      now,
    ),
  );
});

const revisionsOf = Effect.map(Database, (db) =>
  db.all<{ revision: number; source_json: string }>(
    "SELECT revision, source_json FROM revisions WHERE document_id = 'doc_long' ORDER BY revision",
  ),
);

describe("a workspace with a lot of text", () => {
  it("backs up into an archive that restores whole, and counts its text in the estimate", () => {
    const target = workerHost();

    return inWorker(
      Effect.gen(function* () {
        yield* seed;
        const service = yield* WorkspaceBackup;
        const summary = yield* service.describe;
        const original = yield* revisionsOf;
        const text = Arr.reduce(original, 0, (sum, row) => sum + row.source_json.length);

        assert.ok(text > 10 * MIB, `${text} bytes of revision text`);

        const counted = summary.estimatedBytes >= text;

        const stream = yield* service.backupStream;
        const zip = yield* Effect.promise(() => new Response(stream).bytes());

        const restored = yield* Effect.promise(() =>
          inWorker(
            Effect.gen(function* () {
              const target = yield* WorkspaceBackup;
              const body = yield* Stream.make(zip).pipe(Stream.toReadableStreamEffect());
              const result = yield* Effect.result(target.restore(body));
              const rows = yield* revisionsOf;

              return { result, rows };
            }),
            target,
          ),
        );

        assert.equal(Result.getOrThrow(restored.result).counts.revisions, summary.counts.revisions);
        assert.equal(restored.rows.length, REVISIONS);
        assert.deepEqual(restored.rows, original);
        assert.ok(counted, "the estimate counts the metadata");

        const entries = Arr.fromIterable(readZipIndependent(zip).values());

        assert.ok(
          Arr.every(entries, (entry) => entry.bytes.byteLength <= 10 * MIB),
          "no entry is larger than a restore accepts",
        );
      }),
    );
  });

  it("creates metadata part streams on demand, caps revision queries by bytes, and bounds live buffers", () => {
    const LARGE_REVISIONS = 48;
    const baseHost = workerHost();
    const revisionRowCounts: Array<number> = [];
    let observe = false;

    const host = {
      ...baseHost,
      storage: {
        transactionSync: baseHost.storage.transactionSync,
        sql: {
          exec: (
            query: string,
            ...bindings: Parameters<typeof baseHost.storage.sql.exec> extends [string, ...infer R]
              ? R
              : never
          ) => {
            const result = baseHost.storage.sql.exec(query, ...bindings);

            if (
              observe &&
              Str.includes("FROM revisions")(query) &&
              Str.includes("source_json")(query)
            ) {
              const rows = result.toArray();

              revisionRowCounts.push(rows.length);

              return {
                toArray: () => rows,
                rowsWritten: result.rowsWritten,
              };
            }

            return result;
          },
        },
      },
    };

    return Effect.gen(function* () {
      yield* Effect.promise(() =>
        inWorker(
          Effect.gen(function* () {
            const db = yield* Database;
            const now = yield* Clock.currentTimeMillis;

            db.run(
              "INSERT INTO sessions (id, project_key, title, created_by, created_at, updated_at) VALUES ('ses_many', 'locus', 'Many', 'agent', ?, ?)",
              now,
              now,
            );
            db.run(
              "INSERT INTO documents (id, session_id, title, latest_revision, created_at, updated_at) VALUES ('doc_many', 'ses_many', 'Many', ?, ?, ?)",
              LARGE_REVISIONS,
              now,
              now,
            );

            Arr.forEach(Arr.range(1, LARGE_REVISIONS), (revision) =>
              db.run(
                `INSERT INTO revisions (document_id, revision, base_revision, source_json, note, resolves_json, merged, created_at)
                 VALUES ('doc_many', ?, NULL, ?, NULL, '[]', 0, ?)`,
                revision,
                source(revision),
                now,
              ),
            );

            observe = true;

            const service = yield* WorkspaceBackup;
            const stream = yield* service.backupStream;

            // Let microtasks settle without sleeping so any eager ReadableStream pull runs.
            yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));

            const totalRevisions = db.all("SELECT 1 FROM revisions").length;
            const queriesBeforeRead = revisionRowCounts.length;
            const rowsBeforeRead = Arr.reduce(revisionRowCounts, 0, (sum, n) => sum + n);
            const maxRowsPerQuery = Arr.reduce(revisionRowCounts, 0, (max, n) => Math.max(max, n));

            assert.ok(
              maxRowsPerQuery <= 2,
              `revision queries must be capped by bytes, got ${maxRowsPerQuery} rows in one query`,
            );
            assert.equal(
              rowsBeforeRead,
              totalRevisions,
              `expected only the single measurement pass (${totalRevisions} rows) before reading, got ${rowsBeforeRead}`,
            );

            // Read until the first streaming revision query fires, then stop and cancel.
            const reader = stream.getReader();

            while (revisionRowCounts.length === queriesBeforeRead) {
              const next = yield* Effect.promise(() => reader.read());

              assert.equal(next.done, false);
            }

            const streamingQueries = revisionRowCounts.slice(queriesBeforeRead);
            const streamingRows = Arr.reduce(streamingQueries, 0, (sum, n) => sum + n);

            assert.ok(
              streamingRows <= 2,
              `expected at most 2 revision rows streamed on first read, got ${streamingRows}`,
            );

            yield* Effect.promise(() => reader.cancel("paused reader gone"));
            yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));

            const countAtCancel = revisionRowCounts.length;

            yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
            assert.equal(
              revisionRowCounts.length,
              countAtCancel,
              "no revision queries may run after cancel",
            );

            observe = false;
          }),
          host,
        ),
      );

      // Also prove bounded live ArrayBuffer memory under --expose-gc with 48 revisions (~44.6 MiB).
      const script = fileURLToPath(new URL("./fixtures/largeMetadataChild.ts", import.meta.url));

      const child = yield* ChildProcess.make(process.execPath, ["--expose-gc", script], {
        forceKillAfter: "5 seconds",
      });

      const stdout = yield* child.stdout.pipe(Stream.decodeText, Stream.mkString);
      const exitCode = yield* child.exitCode;

      assert.equal(exitCode, 0);

      const ReportSchema = Schema.Struct({
        metadataBytes: Schema.Finite,
        beforeReadBytes: Schema.Finite,
        pausedBytes: Schema.Finite,
        afterCancelBytes: Schema.Finite,
      });

      const report = yield* Schema.decodeEffect(Schema.fromJsonString(ReportSchema))(
        Str.trim(stdout),
      );

      assert.ok(report.metadataBytes > 40 * MIB);
      assert.ok(
        report.beforeReadBytes < 4 * MIB,
        `expected <4 MiB buffered before reading, got ${(report.beforeReadBytes / MIB).toFixed(2)} MiB`,
      );
      assert.ok(
        report.pausedBytes < 8 * MIB,
        `expected <8 MiB buffered while paused mid-revisions, got ${(report.pausedBytes / MIB).toFixed(2)} MiB`,
      );
      assert.ok(
        report.afterCancelBytes < 4 * MIB,
        `expected <4 MiB after cancel, got ${(report.afterCancelBytes / MIB).toFixed(2)} MiB`,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise);
  });
});
