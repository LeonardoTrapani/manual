import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Clock, Deferred, Effect, Exit, Fiber, Option, Schedule, Stream } from "effect";
import * as Arr from "effect/Array";
import { TestClock } from "effect/testing";
import { R2Blobs } from "../src/cloudflare/r2Blobs.ts";
import type { AppError } from "../src/core/errors.ts";
import { Database } from "../src/core/db.ts";
import { WorkspaceBackup } from "../src/files/backup.ts";
import { pngOfSize } from "./fixtures/memory.ts";
import { credentials, inWorker, upload, workerHost } from "./fixtures/worker.ts";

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

  const rows = db.all<{ id: string; mime: string; inline: Uint8Array }>(
    "SELECT id, mime, bytes AS inline FROM blobs",
  );

  const loaded = yield* Effect.forEach(rows, (row) => r2.blobs.load(row), { concurrency: 1 });

  return { rows: rows.length, missing: Arr.filter(loaded, Option.isNone).length };
});

/** Sixteen minutes pass for every staged object. */
const age = Effect.flatMap(Database, (db) =>
  Effect.sync(() => db.run("UPDATE r2_objects SET created_at = created_at - ?", SIXTEEN_MINUTES)),
);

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
          db.run(
            "INSERT INTO restore_staged_ink (restore_id, prompt_id, ink_json) VALUES ('rst_dead', 'prm_dead', '[]')",
          );

          // A new instance of the object, on the same storage: the first one's memory is gone.
          yield* Effect.promise(() =>
            inWorker(
              Effect.gen(function* () {
                const next = yield* Database;
                const r2 = yield* R2Blobs;
                const staged = next.all("SELECT * FROM restore_staged_ink");

                assert.deepEqual(staged, [], "staged rows of the dead restore are gone at start");

                yield* age;
                yield* r2.sweep;

                assert.deepEqual(
                  [host.bucket.objects.size, next.all("SELECT * FROM r2_objects").length],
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
});
