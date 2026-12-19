import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Clock, Deferred, Effect, Exit, Fiber, Option, Schedule, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { TestClock } from "effect/testing";
import { R2Blobs } from "../src/cloudflare/r2Blobs.ts";
import { storedBlob, type BlobRow } from "../src/core/blobs.ts";
import { Database, type SqlBinding, type SqlRow } from "../src/core/sql.ts";
import { normalizeSource } from "../src/core/document.ts";
import { canonicalJson } from "../src/core/ids.ts";
import type { AppError } from "../src/core/errors.ts";
import { WorkspaceBackup } from "../src/files/backup.ts";
import { SAMPLE_DOCUMENT, SAMPLE_SOURCES } from "../src/onboarding/sample.ts";
import { pngOfSize } from "./fixtures/memory.ts";
import { cursor as rowsCursor } from "./fixtures/sqlite.ts";
import { bodyOf, credentials, inWorker, rpc, send, upload, workerHost } from "./fixtures/worker.ts";

/**
 * A restore stages images in R2 under the ids of its backup, for as long as the upload takes. Nothing
 * else may delete them meanwhile: not a second restore, not the orphan sweep. Whatever a crash
 * leaves behind is still cleaned up, and no restore reports success with an image missing.
 */

const NOTES = 6;

const SIXTEEN_MINUTES = 16 * 60_000;

/** A workspace backup with `NOTES` images, made in a Worker of its own. */
const makeBackup = () =>
  inWorker(
    Effect.gen(function* () {
      const { device } = yield* credentials;

      yield* Effect.forEach(
        Arr.range(1, NOTES),
        (n) => upload(device, `restore-${n}`, pngOfSize(20_000 + n)),
        { concurrency: 1 },
      );

      const stream = yield* Effect.flatMap(WorkspaceBackup, (service) => service.backupStream);

      return yield* Effect.promise(() => new Response(stream).bytes());
    }),
  );

/** Where the central directory starts: every entry lies before it. */
const centralDirectory = (zip: Uint8Array) =>
  new DataView(zip.buffer, zip.byteOffset, zip.byteLength).getUint32(zip.byteLength - 6, true);

type Ending = "drop" | "finish";

/** An upload that sends every entry, then waits for `gate` to drop the connection or finish. */
const gated = (zip: Uint8Array, gate: Deferred.Deferred<Ending>) => {
  const cut = centralDirectory(zip);

  return Stream.make(zip.slice(0, cut)).pipe(
    Stream.concat(
      Stream.unwrap(
        gate.pipe(
          Deferred.await,
          Effect.map((ending) =>
            ending === "drop"
              ? Stream.fail(new Error("client disconnected"))
              : Stream.make(zip.slice(cut)),
          ),
        ),
      ),
    ),
    Stream.toReadableStreamEffect<Uint8Array>(),
  );
};

const whole = (zip: Uint8Array) => Stream.make(zip).pipe(Stream.toReadableStreamEffect());

const eventually = (check: () => boolean) =>
  Effect.sync(check).pipe(
    Effect.repeat({ until: (ok) => ok, schedule: Schedule.spaced("5 millis") }),
    Effect.timeout("10 seconds"),
  );

const codeOf = <A>(exit: Exit.Exit<A, AppError>) =>
  Exit.isSuccess(exit)
    ? "restored"
    : Option.match(Exit.findErrorOption(exit), {
        onNone: () => "defect",
        onSome: (error) => error.code,
      });

/** How many of the workspace's image rows have no bytes in R2. */
const missingImages = Effect.gen(function* () {
  const db = yield* Database;
  const r2 = yield* R2Blobs;

  const rows = db.sql.exec<BlobRow>("SELECT id, mime, bytes AS inline FROM blobs").toArray();

  const loaded = yield* Effect.forEach(rows, (row) => r2.blobs.load(storedBlob(row)), {
    concurrency: 1,
  });

  return { rows: rows.length, missing: Arr.filter(loaded, Option.isNone).length };
});

/** Sixteen minutes pass for every staged object. */
const age = Effect.flatMap(Database, (db) =>
  Effect.sync(() =>
    db.sql.exec("UPDATE r2_objects SET created_at = created_at - ?", SIXTEEN_MINUTES),
  ),
);

const makeTextBackup = () =>
  inWorker(
    Effect.gen(function* () {
      const { agent } = yield* credentials;

      yield* rpc(agent, "manual_publish", {
        projectKey: "locus",
        title: "Keep me",
        sections: [{ id: "one", title: "One", body: "Important text" }],
      });

      const stream = yield* Effect.flatMap(WorkspaceBackup, (service) => service.backupStream);

      return yield* Effect.promise(() => new Response(stream).bytes());
    }),
  );

const SetupSample = Schema.Struct({
  result: Schema.Struct({
    structuredContent: Schema.Struct({
      sampleDocument: Schema.Struct({
        documentId: Schema.String,
        sessionId: Schema.String,
        title: Schema.String,
      }),
    }),
  }),
});

const RestoreToolError = Schema.Struct({
  result: Schema.Struct({
    isError: Schema.Boolean,
    content: Schema.Array(Schema.Struct({ text: Schema.String })),
  }),
});

const ErrorBody = Schema.Struct({ error: Schema.String });

const RestoreToolLink = Schema.Struct({
  result: Schema.Struct({
    structuredContent: Schema.Struct({
      upload: Schema.Struct({ url: Schema.String }),
    }),
  }),
});

describe("untouched sample exemption", () => {
  it("refuses restore when a real document is published in the welcome session, upfront and at commit", () =>
    makeBackup().then((zip) =>
      inWorker(
        Effect.gen(function* () {
          const { agent } = yield* credentials;
          const db = yield* Database;
          const service = yield* WorkspaceBackup;

          const setupRes = yield* rpc(agent, "manual_setup", {});

          const { sampleDocument } = (yield* bodyOf(setupRes, SetupSample)).result
            .structuredContent;

          // Issue a one-time restore link while only the untouched sample exists (tests commit-time check).
          const earlyLinkRes = yield* rpc(agent, "manual_restore", {});

          const earlyUrl = (yield* bodyOf(earlyLinkRes, RestoreToolLink)).result.structuredContent
            .upload.url;

          // Now publish a real user document into the welcome session.
          yield* rpc(agent, "manual_publish", {
            sessionId: sampleDocument.sessionId,
            title: "My real plan",
            sections: [{ id: "one", title: "One", body: "Keep me" }],
          });

          const emptyNow = yield* service.isEmpty;

          assert.equal(emptyNow, false, "real doc in welcome session is not empty");

          const refusedLinkRes = yield* rpc(agent, "manual_restore", {});
          const refusedLink = (yield* bodyOf(refusedLinkRes, RestoreToolError)).result;
          const refusedText = Option.getOrThrow(Arr.head(refusedLink.content)).text;

          const refusedPayload = yield* Schema.decodeEffect(Schema.fromJsonString(ErrorBody))(
            refusedText,
          );

          assert.equal(refusedLink.isError, true);
          assert.equal(refusedPayload.error, "workspace_not_empty");

          // Using the link issued before the publish must fail inside the commit transaction.
          const putRes = yield* send(new URL(earlyUrl).pathname, { method: "PUT", body: zip });

          assert.equal(putRes.status, 409);

          const titles = Arr.map(
            db.sql.exec<{ title: string }>("SELECT title FROM documents ORDER BY title").toArray(),
            (row) => row.title,
          );

          assert.deepEqual(titles, ["My real plan", "Welcome to Manual"]);
        }),
      ),
    ));

  it("refuses restore when the sole document in the sample session is not the untouched seed", () =>
    makeBackup().then((zip) =>
      inWorker(
        Effect.gen(function* () {
          const { agent } = yield* credentials;
          const db = yield* Database;
          const service = yield* WorkspaceBackup;

          const setupRes = yield* rpc(agent, "manual_setup", {});

          const { sampleDocument } = (yield* bodyOf(setupRes, SetupSample)).result
            .structuredContent;

          // Replace the seed document with a different v1 document in the same sample session.
          db.sql.exec("DELETE FROM revisions WHERE document_id = ?", sampleDocument.documentId);
          db.sql.exec("DELETE FROM documents WHERE id = ?", sampleDocument.documentId);
          yield* rpc(agent, "manual_publish", {
            sessionId: sampleDocument.sessionId,
            title: "My real plan",
            sections: [{ id: "one", title: "One", body: "Keep me" }],
          });

          const emptyNow = yield* service.isEmpty;

          assert.equal(emptyNow, false);

          const body = yield* whole(zip);
          const exit = yield* Effect.exit(service.restore(body));

          assert.equal(codeOf(exit), "workspace_not_empty");
          assert.deepEqual(
            Arr.map(
              db.sql.exec<{ title: string }>("SELECT title FROM documents").toArray(),
              (row) => row.title,
            ),
            ["My real plan"],
          );
        }),
      ),
    ));

  it("still accepts restore when only the untouched sample exists, even with a cached render", () =>
    makeBackup().then((zip) =>
      inWorker(
        Effect.gen(function* () {
          const { agent } = yield* credentials;
          const db = yield* Database;
          const service = yield* WorkspaceBackup;
          const now = yield* Clock.currentTimeMillis;

          const setupRes = yield* rpc(agent, "manual_setup", {});

          const { sampleDocument } = (yield* bodyOf(setupRes, SetupSample)).result
            .structuredContent;

          // Record a cached render for revision 1 of the sample document.
          db.sql.exec(
            "INSERT INTO blobs (id, mime, sha256, width, height, bytes, created_at) VALUES ('blob_sample_render', 'image/png', ?, 1404, 1872, ?, ?)",
            Str.repeat(64)("0"),
            pngOfSize(64),
            now,
          );
          db.sql.exec(
            "INSERT INTO renders (document_id, revision, section_id, blob_id) VALUES (?, 1, 'try-it', 'blob_sample_render')",
            sampleDocument.documentId,
          );

          const emptyNow = yield* service.isEmpty;

          assert.equal(emptyNow, true);

          const body = yield* whole(zip);
          const exit = yield* Effect.exit(service.restore(body));

          assert.equal(codeOf(exit), "restored");
        }),
      ),
    ));

  /**
   * The sample bodies earlier releases published, pinned here rather than read from
   * src/onboarding/sample.ts, so a wording change there cannot quietly stop a restore recognising them.
   */
  const PUBLISHED_SAMPLE_BODIES = [
    // Plugins 0.1.0-alpha.3 and alpha.4, whose Plugins > Manual opened on Home (b2447c0).
    `This page is ready for your pen. Try the whole loop once:

1. Change the card above by hand: cross out 3 and write 5.
2. Tap Plugins > Send review. Nothing is sent before you do.
3. Ask your agent, "Read my notes and revise the plan."
4. Tap Plugins > Manual: Home shows Welcome to Manual v2. Tap Open ›. Your handwriting stays on version 1.`,
    // Plugins before 0.1.0-alpha.3, with the Plans tab (17003bc^).
    `This page is ready for your pen. Try the whole loop once:

1. Change the card above by hand: cross out 3 and write 5.
2. Tap Plugins > Send review. Nothing is sent before you do.
3. Ask your agent, "Read my notes and revise the plan."
4. Open Plugins > Manual > Plans, tap Refresh and tap Open v2 PDF. Your handwriting stays on version 1.`,
  ] as const;

  it("still counts a sample an earlier release published, in its old wording, as untouched", () =>
    inWorker(
      Effect.gen(function* () {
        const { agent } = yield* credentials;
        const db = yield* Database;
        const service = yield* WorkspaceBackup;
        const setupRes = yield* rpc(agent, "manual_setup", {});
        const { sampleDocument } = (yield* bodyOf(setupRes, SetupSample)).result.structuredContent;
        const home = Option.getOrThrow(Arr.get(SAMPLE_SOURCES, 1));
        const legacy = Option.getOrThrow(Arr.get(SAMPLE_SOURCES, 2));

        assert.equal(SAMPLE_SOURCES.length, 3);
        assert.ok(Str.includes("Home shows Welcome to Manual v2")(home.sections[0].body));
        assert.ok(Str.includes("tap Refresh")(legacy.sections[0].body));

        const withBody = (body: string) => {
          db.sql.exec(
            "UPDATE revisions SET source_json = ? WHERE document_id = ?",
            canonicalJson(
              normalizeSource(SAMPLE_DOCUMENT.title, [{ ...SAMPLE_DOCUMENT.sections[0], body }]),
            ),
            sampleDocument.documentId,
          );

          return service.isEmpty;
        };

        // The wording for plugins 0.1.0-alpha.3 and alpha.4 (Home), then the one before them.
        for (const earlier of [home, legacy]) {
          db.sql.exec(
            "UPDATE revisions SET source_json = ? WHERE document_id = ?",
            canonicalJson(normalizeSource(earlier.title, earlier.sections)),
            sampleDocument.documentId,
          );

          const empty = yield* service.isEmpty;

          assert.equal(empty, true);
        }

        // Each body as it was published, byte for byte, independent of the source file.
        for (const published of PUBLISHED_SAMPLE_BODIES) {
          const empty = yield* withBody(published);

          assert.equal(empty, true, published);
        }

        // An edited body is the user's work, not the sample: the comparison is not vacuous.
        const edited = yield* withBody(`${PUBLISHED_SAMPLE_BODIES[0]} Edited.`);

        assert.equal(edited, false);
      }),
    ));
});

describe("restore while other work runs", () => {
  it("refuses a second restore while one runs, and keeps its images when the first drops", () => {
    const host = workerHost();

    return makeBackup().then((zip) =>
      inWorker(
        Effect.gen(function* () {
          const service = yield* WorkspaceBackup;
          const gateA = yield* Deferred.make<Ending>();
          const gateB = yield* Deferred.make<Ending>();
          const bodyA = yield* gated(zip, gateA);
          const bodyB = yield* gated(zip, gateB);

          const first = yield* service.restore(bodyA).pipe(Effect.exit, Effect.forkChild);

          yield* eventually(() => host.bucket.objects.size === NOTES);

          const second = yield* service.restore(bodyB).pipe(Effect.exit, Effect.forkChild);

          // Before the lock, the second restore staged the same ids again; now it ends at once.
          yield* eventually(
            () => second.pollUnsafe() !== undefined || host.bucket.calls.put >= 2 * NOTES,
          );

          yield* Deferred.succeed(gateA, "drop");
          const firstExit = yield* Fiber.join(first);

          yield* Deferred.succeed(gateB, "finish");
          const secondExit = yield* Fiber.join(second);

          assert.deepEqual(
            [codeOf(firstExit), codeOf(secondExit)],
            ["internal", "restore_in_progress"],
          );

          const again = yield* whole(zip);
          const third = yield* Effect.exit(service.restore(again));

          assert.equal(codeOf(third), "restored");
          const images = yield* missingImages;

          assert.deepEqual(images, { rows: NOTES, missing: 0 });
        }),
        host,
      ),
    );
  });

  it("keeps a slow restore's images through the orphan sweep", () => {
    const host = workerHost();

    return makeBackup().then((zip) =>
      inWorker(
        Effect.gen(function* () {
          const service = yield* WorkspaceBackup;
          const r2 = yield* R2Blobs;
          const gate = yield* Deferred.make<Ending>();
          const body = yield* gated(zip, gate);
          const running = yield* service.restore(body).pipe(Effect.exit, Effect.forkChild);

          yield* eventually(() => host.bucket.objects.size === NOTES);
          yield* age;
          yield* r2.sweep;

          assert.equal(host.bucket.objects.size, NOTES, "the sweep left the held images");

          yield* Deferred.succeed(gate, "finish");
          const exit = yield* Fiber.join(running);

          assert.equal(codeOf(exit), "restored");
          const images = yield* missingImages;

          assert.deepEqual(images, { rows: NOTES, missing: 0 });
        }),
        host,
      ),
    );
  });

  it("cleans up after a restore that died with its object, and lets the next one run", () => {
    const host = workerHost();

    return makeBackup().then((zip) =>
      inWorker(
        Effect.gen(function* () {
          const service = yield* WorkspaceBackup;
          const db = yield* Database;
          const gate = yield* Deferred.make<Ending>();
          const body = yield* gated(zip, gate);
          const dead = yield* service.restore(body).pipe(Effect.exit, Effect.forkChild);

          yield* eventually(() => host.bucket.objects.size === NOTES);
          db.sql.exec(
            "INSERT INTO restore_staged_ink (restore_id, prompt_id, ink_json) VALUES ('rst_dead', 'prm_dead', '[]')",
          );

          // A new instance of the object, on the same storage: the first one's memory is gone.
          yield* Effect.promise(() =>
            inWorker(
              Effect.gen(function* () {
                const next = yield* Database;
                const r2 = yield* R2Blobs;
                const staged = next.sql.exec("SELECT * FROM restore_staged_ink").toArray();

                assert.deepEqual(staged, [], "staged rows of the dead restore are gone at start");

                yield* age;
                yield* r2.sweep;

                assert.deepEqual(
                  [
                    host.bucket.objects.size,
                    next.sql.exec("SELECT * FROM r2_objects").toArray().length,
                  ],
                  [0, 0],
                  "the sweep removed the dead restore's images",
                );

                const restore = yield* WorkspaceBackup;
                const again = yield* whole(zip);
                const exit = yield* Effect.exit(restore.restore(again));

                assert.equal(codeOf(exit), "restored");
              }),
              host,
            ),
          );

          yield* Deferred.succeed(gate, "drop");
          yield* Fiber.join(dead);
          const images = yield* missingImages;

          assert.deepEqual(images, { rows: NOTES, missing: 0 });
        }),
        host,
      ),
    );
  });

  it("refuses to commit when a staged image is gone, and leaves the workspace empty", () => {
    const host = workerHost();

    return makeBackup().then((zip) =>
      inWorker(
        Effect.gen(function* () {
          const service = yield* WorkspaceBackup;
          const gate = yield* Deferred.make<Ending>();
          const body = yield* gated(zip, gate);
          const running = yield* service.restore(body).pipe(Effect.exit, Effect.forkChild);

          yield* eventually(() => host.bucket.objects.size === NOTES);
          const lost = Option.getOrThrow(Arr.head(Arr.fromIterable(host.bucket.objects.keys())));

          host.bucket.objects.delete(lost);
          yield* Deferred.succeed(gate, "finish");
          const exit = yield* Fiber.join(running);

          assert.equal(codeOf(exit), "restore_interrupted");
          const empty = yield* service.isEmpty;

          assert.equal(empty, true);
        }),
        host,
      ),
    );
  });

  it("gives up on an upload that stops sending, so the next restore can run", () => {
    const host = workerHost();

    return makeBackup().then((zip) =>
      inWorker(
        Effect.gen(function* () {
          const service = yield* WorkspaceBackup;
          const clock = yield* TestClock.make();
          const gate = yield* Deferred.make<Ending>();
          const body = yield* gated(zip, gate);

          const stalled = yield* service
            .restore(body)
            .pipe(Effect.provideService(Clock.Clock, clock), Effect.exit, Effect.forkChild);

          yield* eventually(() => host.bucket.objects.size === NOTES);
          yield* clock.adjust("3 minutes");
          const exit = yield* Fiber.join(stalled).pipe(Effect.timeout("10 seconds"));

          assert.equal(codeOf(exit), "restore_stalled");

          const again = yield* whole(zip);
          const next = yield* Effect.exit(service.restore(again));

          assert.equal(codeOf(next), "restored");
        }).pipe(Effect.scoped),
        host,
      ),
    );
  });

  it("verifies every staged metadata table at commit and leaves the sample untouched on mismatch", () => {
    const baseHost = workerHost();
    const staged = Deferred.makeUnsafe<void>();
    let insertedRows = 0;

    // Signal deterministically as soon as the upload has staged all metadata rows.
    const host = {
      ...baseHost,
      storage: {
        transactionSync: baseHost.storage.transactionSync,
        sql: {
          exec: <T extends SqlRow>(query: string, ...bindings: ReadonlyArray<SqlBinding>) => {
            const result = baseHost.storage.sql.exec<T>(query, ...bindings);

            if (Str.includes("INSERT INTO restore_staged_rows")(query)) {
              insertedRows += 1;

              // Text-only backup has 2 sessions, 2 documents, 2 revisions = 6 rows.
              if (insertedRows >= 6) Deferred.doneUnsafe(staged, Exit.void);
            }

            return result;
          },
        },
      },
    };

    return makeTextBackup().then((zip) =>
      inWorker(
        Effect.gen(function* () {
          const service = yield* WorkspaceBackup;
          const db = yield* Database;
          const gate = yield* Deferred.make<Ending>();

          const body = yield* gated(zip, gate);
          const running = yield* service.restore(body).pipe(Effect.exit, Effect.forkChild);

          yield* Deferred.await(staged);

          // Clear staged metadata rows (inline blobs and ink are already 0 for a text-only backup).
          db.sql.exec("DELETE FROM restore_staged_rows");

          yield* Deferred.succeed(gate, "finish");
          const exit = yield* Fiber.join(running);

          assert.equal(codeOf(exit), "restore_interrupted");

          const titles = Arr.map(
            db.sql.exec<{ title: string }>("SELECT title FROM documents").toArray(),
            (row) => row.title,
          );

          assert.deepEqual(
            titles,
            ["Welcome to Manual"],
            "the untouched sample stays intact when staged rows are missing",
          );
        }),
        host,
      ),
    );
  });

  it("prevents an in-flight orphan sweep from deleting a key restored by a retry", () => {
    const host = workerHost();

    return makeBackup().then((zip) =>
      Effect.gen(function* () {
        // 1) A truncated upload leaves orphan tracking rows in r2_objects, then ages past ORPHAN_AGE.
        yield* Effect.promise(() =>
          inWorker(
            Effect.gen(function* () {
              const service = yield* WorkspaceBackup;
              const db = yield* Database;
              const truncated = yield* whole(zip.slice(0, -22));
              const outcome = yield* Effect.exit(service.restore(truncated));

              assert.notEqual(codeOf(outcome), "restored");
              assert.equal(db.sql.exec("SELECT id FROM r2_objects").toArray().length, NOTES);
              yield* age;
            }),
            host,
          ),
        );

        // 2) Pause the bucket delete right after sweep selects the orphan keys.
        const deleteStarted = Promise.withResolvers<ReadonlyArray<string>>();
        const resumeDelete = Promise.withResolvers<void>();
        const originalDelete = host.bucket.binding.delete;

        host.bucket.binding.delete = (keys) =>
          Effect.andThen(
            Effect.promise(() => {
              deleteStarted.resolve(Arr.ensure(keys));

              return resumeDelete.promise;
            }),
            originalDelete(keys),
          );

        yield* Effect.promise(() =>
          inWorker(
            Effect.gen(function* () {
              const service = yield* WorkspaceBackup;
              const r2 = yield* R2Blobs;
              const db = yield* Database;

              const sweepFiber = yield* Effect.forkChild(r2.sweep);
              const deletingKeys = yield* Effect.promise(() => deleteStarted.promise);

              assert.equal(deletingKeys.length, NOTES);

              // While deletion is in flight, retrying the same ZIP must not reuse/commit those keys.
              const firstBody = yield* whole(zip);
              const duringSweep = yield* Effect.exit(service.restore(firstBody));

              assert.equal(codeOf(duringSweep), "blob_deleting");
              assert.equal(db.sql.exec("SELECT id FROM blobs").toArray().length, 0);

              // Let the sweep finish deleting the old orphans.
              resumeDelete.resolve();
              yield* Fiber.join(sweepFiber);
              host.bucket.binding.delete = originalDelete;

              assert.equal(host.bucket.objects.size, 0);
              assert.equal(db.sql.exec("SELECT id FROM r2_objects").toArray().length, 0);

              // Retrying now commits cleanly with every blob intact in R2 and SQLite.
              const retryBody = yield* whole(zip);
              const afterSweep = yield* Effect.exit(service.restore(retryBody));

              assert.equal(codeOf(afterSweep), "restored");
              assert.equal(host.bucket.objects.size, NOTES);
              assert.equal(db.sql.exec("SELECT id FROM r2_objects").toArray().length, NOTES);

              const images = yield* missingImages;

              assert.deepEqual(images, { rows: NOTES, missing: 0 });
            }),
            host,
          ),
        );
      }).pipe(Effect.runPromise),
    );
  });

  it("re-checks orphan status right before deleting so a stored blob is never swept", () => {
    const baseHost = workerHost();
    const id = "blob_recheck_1";
    let intercept = false;
    let inserted = false;
    let storedAt = 0;

    // Simulate a blob becoming stored after sweep reserves it and right before R2 deletion.
    const host = {
      ...baseHost,
      storage: {
        transactionSync: baseHost.storage.transactionSync,
        sql: {
          exec: <T extends SqlRow>(query: string, ...bindings: ReadonlyArray<SqlBinding>) => {
            const res = baseHost.storage.sql.exec<T>(query, ...bindings);

            if (intercept && !inserted && query === "SELECT 1 AS found FROM blobs WHERE id = ?") {
              inserted = true;
              baseHost.storage.sql.exec(
                "INSERT INTO blobs (id, mime, sha256, width, height, bytes, created_at) VALUES (?, 'image/png', ?, 1, 1, ?, ?)",
                id,
                Str.repeat(64)("0"),
                new Uint8Array(0),
                storedAt,
              );
            }

            return res;
          },
        },
      },
    };

    return inWorker(
      Effect.gen(function* () {
        const db = yield* Database;
        const r2 = yield* R2Blobs;
        const now = yield* Clock.currentTimeMillis;
        const bytes = pngOfSize(64);
        const key = `spaces/TEST/blobs/${id}`;

        storedAt = now;

        // Seed an aged orphan in R2 and r2_objects.
        host.bucket.objects.set(key, { bytes, contentType: "image/png" });
        db.sql.exec(
          "INSERT INTO r2_objects (id, size, created_at) VALUES (?, ?, ?)",
          id,
          bytes.byteLength,
          now - SIXTEEN_MINUTES,
        );

        intercept = true;
        yield* r2.sweep;
        intercept = false;

        assert.equal(host.bucket.calls.delete, 0, "re-check must skip R2 delete for stored blob");
        assert.equal(host.bucket.objects.has(key), true, "stored blob must not be deleted from R2");
        assert.equal(db.sql.exec("SELECT id FROM r2_objects WHERE id = ?", id).toArray().length, 1);
      }),
      host,
    );
  });

  it("pages staged revision reads by byte budget and still restores an oversized row", () => {
    const sections = (count: number, size: number, tag: string) =>
      Arr.makeBy(count, (index) => ({
        id: `sec-${index + 1}`,
        title: `Section ${index + 1}`,
        body: `${tag}-${index + 1} ${Str.repeat(size)("x")}`,
      }));

    const makeLargeRevisionBackup = () =>
      inWorker(
        Effect.gen(function* () {
          const { agent } = yield* credentials;

          const published = yield* rpc(agent, "manual_publish", {
            projectKey: "locus",
            title: "Large revisions",
            sections: sections(6, 40_000, "r1"),
          });

          const docId = (yield* bodyOf(
            published,
            Schema.Struct({
              result: Schema.Struct({
                structuredContent: Schema.Struct({ documentId: Schema.String }),
              }),
            }),
          )).result.structuredContent.documentId;

          yield* rpc(agent, "manual_update", {
            documentId: docId,
            baseRevision: 1,
            sections: sections(6, 40_000, "r2"),
          });
          // Single revision larger than QUERY_BYTES (512 KiB).
          yield* rpc(agent, "manual_update", {
            documentId: docId,
            baseRevision: 2,
            sections: sections(15, 45_000, "r3"),
          });
          yield* rpc(agent, "manual_update", {
            documentId: docId,
            baseRevision: 3,
            sections: sections(6, 40_000, "r4"),
          });

          const stream = yield* Effect.flatMap(WorkspaceBackup, (service) => service.backupStream);
          const zip = yield* Effect.promise(() => new Response(stream).bytes());

          return { docId, zip };
        }),
      );

    return makeLargeRevisionBackup().then(({ docId, zip }) => {
      const baseHost = workerHost();
      const revisionBatches: Array<number> = [];

      const host = {
        ...baseHost,
        storage: {
          transactionSync: baseHost.storage.transactionSync,
          sql: {
            exec: <T extends SqlRow>(query: string, ...bindings: ReadonlyArray<SqlBinding>) => {
              const cursor = baseHost.storage.sql.exec<T>(query, ...bindings);

              if (
                Str.includes("FROM restore_staged_rows")(query) &&
                Str.includes("SELECT r.ord, r.json")(query) &&
                bindings[1] === "revisions"
              ) {
                const rows = cursor.toArray();

                revisionBatches.push(rows.length);

                return rowsCursor(rows, cursor.rowsWritten, () => undefined);
              }

              return cursor;
            },
          },
        },
      };

      return inWorker(
        Effect.gen(function* () {
          const service = yield* WorkspaceBackup;
          const db = yield* Database;
          const body = yield* whole(zip);
          const result = yield* service.restore(body);

          const batchList = Arr.join(Arr.map(revisionBatches, String), ",");

          assert.equal(result.restored, true);
          assert.equal(result.counts.revisions, 5);
          assert.ok(
            revisionBatches.length >= 3,
            `expected byte-bounded paging across staged revisions, got batches [${batchList}]`,
          );
          assert.ok(
            Arr.every(revisionBatches, (size) => size < 5),
            `expected no single staged query to load all 5 revisions, got [${batchList}]`,
          );
          assert.equal(
            Arr.reduce(revisionBatches, 0, (sum, size) => sum + size),
            5,
          );

          const restoredRevs = Arr.map(
            db.sql
              .exec<{ readonly revision: number }>(
                "SELECT revision FROM revisions WHERE document_id = ? ORDER BY revision",
                docId,
              )
              .toArray(),
            (row) => row.revision,
          );

          assert.deepEqual(restoredRevs, [1, 2, 3, 4]);
        }),
        host,
      );
    });
  });
});
