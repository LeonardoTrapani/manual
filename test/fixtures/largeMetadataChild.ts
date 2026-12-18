// Child process launched with `--expose-gc` to prove backup does not eagerly buffer metadata parts
// before the caller reads, and keeps live ArrayBuffer memory bounded while streaming 48 large revisions.

import assert from "node:assert/strict";
import { Clock, Effect } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { Database } from "../../src/core/sql.ts";
import { canonicalJson } from "../../src/core/ids.ts";
import { WorkspaceBackup } from "../../src/files/backup.ts";
import { inWorker, workerHost } from "./worker.ts";

const REVISIONS = 48;

const MIB = 1024 * 1024;

const source = (revision: number) =>
  canonicalJson({
    title: `Long document ${revision}`,
    sections: Arr.makeBy(20, (index) => ({
      id: `section-${index}`,
      title: `Section ${index}`,
      body: `${revision}:${index} ${Str.repeat(1800)("lorem ipsum dolor sit amet ")}`,
    })),
  });

const arrayBuffers = () => {
  const gc = globalThis.gc;

  assert.ok(gc !== undefined, "largeMetadataChild must run with --expose-gc");

  let previous = Number.POSITIVE_INFINITY;

  for (let pass = 0; pass < 5; pass += 1) {
    gc();
    const current = process.memoryUsage().arrayBuffers;

    // A single synchronous gc() leaves dead ArrayBuffer backing stores queued for V8's background
    // ArrayBufferSweeper; a subsequent GC synchronously joins that sweeper before reading.
    if (pass > 0 && current === previous) return current;

    previous = current;
  }

  return previous;
};

const host = workerHost();

const report = await inWorker(
  Effect.gen(function* () {
    const db = yield* Database;
    const now = yield* Clock.currentTimeMillis;

    db.sql.exec(
      "INSERT INTO sessions (id, project_key, title, created_by, created_at, updated_at) VALUES ('ses_long', 'locus', 'Long', 'agent', ?, ?)",
      now,
      now,
    );
    db.sql.exec(
      "INSERT INTO documents (id, session_id, title, latest_revision, created_at, updated_at) VALUES ('doc_long', 'ses_long', 'Long', ?, ?, ?)",
      REVISIONS,
      now,
      now,
    );

    Arr.forEach(Arr.range(1, REVISIONS), (revision) =>
      db.sql.exec(
        `INSERT INTO revisions (document_id, revision, base_revision, source_json, note, resolves_json, merged, created_at)
         VALUES ('doc_long', ?, NULL, ?, NULL, '[]', 0, ?)`,
        revision,
        source(revision),
        now,
      ),
    );

    const service = yield* WorkspaceBackup;
    const summary = yield* service.describe;

    assert.ok(
      summary.metadataBytes > 40 * MIB,
      `expected >40 MiB metadata, got ${summary.metadataBytes}`,
    );

    const baseline = arrayBuffers();
    const stream = yield* service.backupStream;

    // Drain microtasks without sleeping so any eager ReadableStream prefetch runs.
    yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));

    const beforeReadBytes = arrayBuffers() - baseline;

    const reader = stream.getReader();
    let streamedBytes = 0;

    // Read past manifest.json and small tables until at least 1 MiB of revision data has been read.
    while (streamedBytes < 2 * MIB) {
      const next = yield* Effect.promise(() => reader.read());

      assert.equal(next.done, false);
      streamedBytes += next.value.byteLength;
    }

    const pausedBytes = arrayBuffers() - baseline;

    yield* Effect.promise(() => reader.cancel("done"));

    const afterCancelBytes = arrayBuffers() - baseline;

    return {
      metadataBytes: summary.metadataBytes,
      beforeReadBytes,
      pausedBytes,
      afterCancelBytes,
    };
  }),
  host,
);

process.stdout.write(`${canonicalJson(report)}\n`);
