import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Clock, Effect, Result, Stream } from "effect";
import * as Arr from "effect/Array";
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
});
