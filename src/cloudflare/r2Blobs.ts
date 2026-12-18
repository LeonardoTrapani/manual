// Blobs in R2 for a Durable Object. A row in the object's SQLite and an object in R2 cannot commit
// together, so the order makes every interruption harmless:
//
// 1. the object is recorded in `r2_objects`, then written to R2;
// 2. the store's transaction writes the `blobs` row that refers to it.
//
// An object without a row is an orphan: a refused note, a failed write, a crash in between. The
// request that staged it deletes it at once, and the Durable Object's alarm again later: a write
// that was interrupted, or whose answer was lost, can still land after the first delete. A row never
// exists without an object that R2 acknowledged.
//
// A restore stages images under the ids of its backup, for as long as its upload takes. Until its
// scope closes they are held: the sweep leaves them, however old, and nothing else may stage the same
// id. The hold lives in memory, so a restore that dies with the object leaves ordinary orphans.

import {
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  MutableHashSet,
  Option,
  Predicate,
  Schedule,
} from "effect";
import * as Arr from "effect/Array";

import {
  Blobs,
  stagedBlob,
  stagedBlobWithId,
  type StoredBlob,
  type UploadedImage,
} from "../core/blobs.ts";
import { Database, first } from "../core/sql.ts";
import { AppError, attempt } from "../core/errors.ts";
import { canonicalJson } from "../core/ids.ts";
import { LIMITS } from "../protocol/device.ts";

/** R2 reports a missing object (or a refused conditional put) as null. */
type R2Missing = null;

/**
 * The part of a Worker's R2 bucket binding Manual uses: the Durable Object's own (Alchemy's
 * `ReadWriteBucket(...).raw`), or the tests' buckets. Alchemy's Effect client is not used: each of
 * its calls requires the `RuntimeContext` of the event running it, and the service calls these from
 * closures built once per space, where no event's context flows.
 */
export interface R2BucketLike {
  put: (
    key: string,
    value: Uint8Array,
    options: {
      readonly httpMetadata: { readonly contentType: string };
      /** R2 refuses the object when its bytes do not have this digest. */
      readonly sha256: string;
    },
  ) => Promise<{ readonly key: string } | R2Missing>;
  get: (key: string) => Promise<R2ObjectLike | R2Missing>;
  /** Whether the object is there, without its body. */
  head: (key: string) => Promise<object | R2Missing>;
  /** Deletes every key, those already gone included. */
  delete: (keys: Array<string>) => Promise<void>;
}

interface R2ObjectLike {
  arrayBuffer: () => Promise<ArrayBuffer>;
}

/** A Durable Object without a pending alarm says null. */
type NoAlarm = null;

/** The alarm of a Durable Object: at most one pending time. */
export interface AlarmLike {
  getAlarm: () => Promise<number | NoAlarm>;
  setAlarm: (scheduledTime: number) => Promise<void>;
}

/** In-memory holds and active deletes shared across service rebuilds (reconfiguration). */
export interface R2BlobsCoordination {
  readonly held: MutableHashSet.MutableHashSet<string>;
  readonly deleting: MutableHashSet.MutableHashSet<string>;
}

export const makeR2BlobsCoordination = (): R2BlobsCoordination => ({
  held: MutableHashSet.empty<string>(),
  deleting: MutableHashSet.empty<string>(),
});

export interface R2BlobsOptions {
  readonly bucket: R2BucketLike;
  /** Everything this space stores is under it: no other space's keys can be named from here. */
  readonly prefix: string;
  readonly alarm: AlarmLike;
  /** Shared across service rebuilds so active restore holds and in-flight deletes survive. */
  readonly coordination?: R2BlobsCoordination;
}

/** Longer than any request lives: an object this old without a row will never get one. */
const ORPHAN_AGE = Duration.minutes(15);

/** Keys deleted per pass; R2 takes at most 1000 in one call. */
const SWEEP_BATCH = 500;

/**
 * Image bytes in one answer to an agent. In base64, inside its JSON, an answer takes several times
 * its size, and the isolate has 128 MB. A single annotation is always answered whole.
 */
export const ANSWER_BYTES = 10 * 1024 * 1024;

const NO_BYTES = new Uint8Array(0);

/**
 * R2 fails now and then under load. Every call here is safe to repeat (one key, one value), so a
 * short blip never reaches the tablet; a longer outage does, as a 503 it retries on its own.
 */
const RETRY = Schedule.exponential(Duration.millis(50), 3).pipe(
  Schedule.jittered,
  Schedule.upTo({ times: 2 }),
);

const tooLarge = (bytes: number) =>
  new AppError({
    status: 413,
    code: "image_too_large",
    message: `A blob of ${bytes} bytes exceeds ${LIMITS.imageBytes} bytes`,
  });

const unavailable = (cause: unknown) =>
  new AppError({
    status: 503,
    code: "blob_store_unavailable",
    message: "Blob store failed",
    cause,
  });

const notStored = (key: string) =>
  new AppError({
    status: 503,
    code: "blob_store_unavailable",
    message: `Blob store did not write ${key}`,
  });

const alarmFailed = (cause: unknown) =>
  new AppError({ status: 503, code: "alarm_unavailable", message: "Alarm failed", cause });

const ORPHANS = `FROM r2_objects WHERE NOT EXISTS (SELECT 1 FROM blobs WHERE blobs.id = r2_objects.id)`;

/** How many leading sizes fit in `budget` together, and at least one. */
const fittingSizes = (sizes: ReadonlyArray<number>, budget: number) => {
  const ends = Arr.drop(
    Arr.scan(sizes, 0, (sum, size) => sum + size),
    1,
  );

  return Math.max(1, Arr.takeWhile(ends, (end) => end <= budget).length);
};

export class R2Blobs extends Context.Service<
  R2Blobs,
  {
    readonly blobs: (typeof Blobs)["Service"];
    /** Deletes old orphans, held ones aside, and asks for the next alarm while any is left. */
    readonly sweep: Effect.Effect<void, AppError>;
  }
>()("manual/cloudflare/r2Blobs") {
  static readonly make = Effect.fn("R2Blobs.make")(function* ({
    alarm,
    bucket,
    coordination,
    prefix,
  }: R2BlobsOptions) {
    const db = yield* Database;

    /** One call to the bucket: a 503 once R2 keeps failing. */
    const r2 = <A>(call: () => Promise<A>) => Effect.tryPromise({ try: call, catch: unavailable });

    const remove = (keys: ReadonlyArray<string>) =>
      Effect.retry(
        r2(() => bucket.delete([...keys])),
        RETRY,
      );

    yield* attempt(() =>
      db.sql.exec(
        "CREATE TABLE IF NOT EXISTS r2_objects (id TEXT PRIMARY KEY, size INTEGER NOT NULL, created_at INTEGER NOT NULL)",
      ),
    );

    const keyOf = (id: string) => `${prefix}${id}`;

    /** Ids a restore staged and has not yet committed or dropped, and ids currently being deleted. */
    const { deleting, held } = coordination ?? makeR2BlobsCoordination();

    const isStoredSync = (id: string) =>
      first(db.sql.exec("SELECT 1 AS found FROM blobs WHERE id = ?", id)) !== undefined;

    const forget = (ids: ReadonlyArray<string>) =>
      attempt(() =>
        db.transactionSync(() =>
          Arr.forEach(ids, (id) =>
            db.sql.exec(
              "DELETE FROM r2_objects WHERE id = ? AND NOT EXISTS (SELECT 1 FROM blobs WHERE blobs.id = r2_objects.id)",
              id,
            ),
          ),
        ),
      );

    /**
     * Writes one object, which R2 checks against its digest. Its own function: a closure over
     * `image` in `stageBlob` would share that scope with the release there, and keep the bytes.
     */
    const write = (key: string, image: UploadedImage, contentType: string) => {
      const options = { httpMetadata: { contentType }, sha256: image.sha256 };

      return r2(() => bucket.put(key, image.bytes, options)).pipe(
        // R2 answers null when it did not write the object: never report that as stored.
        Effect.filterOrFail(Predicate.isNotNull, () => notStored(key)),
        Effect.retry(RETRY),
      );
    };

    const removeObjects = (ids: ReadonlyArray<string>) =>
      Effect.andThen(remove(Arr.map(ids, keyOf)), forget(ids));

    /** Makes sure an alarm will look for orphans, without delaying an earlier alarm. */
    const armSweep = Effect.gen(function* () {
      const pending = yield* Effect.tryPromise({ try: () => alarm.getAlarm(), catch: alarmFailed });
      const at = (yield* Clock.currentTimeMillis) + Duration.toMillis(ORPHAN_AGE);

      if (Option.exists(Option.fromNullOr(pending), (existing) => existing <= at)) return;

      yield* Effect.tryPromise({ try: () => alarm.setAlarm(at), catch: alarmFailed });
    });

    const isStored = (id: string) => attempt(() => isStoredSync(id));

    /** Runs when the request ends, however it ends. The record of an orphan stays for the sweep. */
    const settle = (id: string) =>
      Effect.flatMap(isStored(id), (stored) => (stored ? Effect.void : remove([keyOf(id)]))).pipe(
        Effect.catch((error) => Effect.logWarning("manual: orphan left for the sweep", error)),
      );

    const stageBlob = Effect.fn("Blobs.stageBlob")(function* (
      blob: ReturnType<typeof stagedBlob>,
      image: UploadedImage,
    ) {
      const now = yield* Clock.currentTimeMillis;
      // No closure here may refer to `image`: the release below lives until the scope closes, and
      // would keep the bytes of every image a restore staged alive until then.
      const { id } = blob;
      const size = image.bytes.byteLength;
      const key = keyOf(id);

      // Refused before anything is recorded or sent.
      if (size > LIMITS.imageBytes) return yield* tooLarge(size);

      yield* armSweep;
      yield* Effect.acquireRelease(
        attempt(() =>
          db.sql.exec(
            "INSERT OR REPLACE INTO r2_objects (id, size, created_at) VALUES (?, ?, ?)",
            id,
            size,
            now,
          ),
        ),
        () => settle(id),
      );
      yield* write(key, image, blob.mime);

      return blob;
    });

    const stage = Effect.fn("Blobs.stage")((image: UploadedImage) =>
      stageBlob(stagedBlob(image, NO_BYTES), image),
    );

    const stageWithId = Effect.fn("Blobs.stageWithId")(function* (
      id: string,
      image: UploadedImage,
    ) {
      // Check stored/held/deleting and reserve `id` in one synchronous step so `held` and
      // `deleting` remain disjoint and no sweep can select or delete `id` while staged.
      yield* Effect.acquireRelease(
        attempt(() => {
          if (isStoredSync(id)) {
            throw new AppError({
              status: 409,
              code: "blob_exists",
              message: `Blob ${id} is already stored`,
            });
          }

          if (MutableHashSet.has(held, id)) {
            throw new AppError({
              status: 409,
              code: "blob_staging",
              message: `Blob ${id} is being restored by another upload`,
            });
          }

          if (MutableHashSet.has(deleting, id)) {
            throw new AppError({
              status: 409,
              code: "blob_deleting",
              message: `Blob ${id} is being removed by cleanup; upload the backup again`,
            });
          }

          MutableHashSet.add(held, id);
        }),
        () => Effect.sync(() => MutableHashSet.remove(held, id)),
      );

      return yield* stageBlob(stagedBlobWithId(id, image, NO_BYTES), image);
    });

    const missing = Effect.fn("Blobs.missing")((ids: ReadonlyArray<string>) =>
      Effect.filter(
        ids,
        (id) =>
          MutableHashSet.has(deleting, id)
            ? Effect.succeed(true)
            : r2(() => bucket.head(keyOf(id))).pipe(
                Effect.retry(RETRY),
                Effect.map(Predicate.isNull),
              ),
        {
          concurrency: 8,
        },
      ),
    );

    const read = (key: string) =>
      Effect.gen(function* () {
        const object = yield* r2(() => bucket.get(key));

        if (object === null) return Option.none<Uint8Array>();

        const buffer = yield* r2(() => object.arrayBuffer());

        return Option.some(new Uint8Array(buffer));
      });

    const load = Effect.fn("Blobs.load")((blob: StoredBlob) =>
      Effect.retry(read(keyOf(blob.id)), RETRY),
    );

    const storedSize = (id: string) =>
      Option.fromUndefinedOr(
        first(db.sql.exec<{ size: number }>("SELECT size FROM r2_objects WHERE id = ?", id))?.size,
      );

    const sizeOf = (id: string) => Option.getOrElse(storedSize(id), () => 0);

    const fitting = (answers: ReadonlyArray<ReadonlyArray<string>>) =>
      fittingSizes(
        Arr.map(answers, (ids) => Arr.reduce(ids, 0, (sum, id) => sum + sizeOf(id))),
        ANSWER_BYTES,
      );

    const reserveOrphans = (before: number) =>
      Effect.acquireRelease(
        attempt(() => {
          const excluded = canonicalJson([
            ...Arr.fromIterable(held),
            ...Arr.fromIterable(deleting),
          ]);

          const candidates = db.sql
            .exec<{ id: string }>(
              `SELECT id ${ORPHANS} AND created_at <= ?
               AND id NOT IN (SELECT value FROM json_each(?)) LIMIT ?`,
              before,
              excluded,
              SWEEP_BATCH,
            )
            .toArray();

          const reserved = Arr.filter(
            Arr.map(candidates, (object) => object.id),
            (id) =>
              !MutableHashSet.has(held, id) &&
              !MutableHashSet.has(deleting, id) &&
              !isStoredSync(id),
          );

          Arr.forEach(reserved, (id) => MutableHashSet.add(deleting, id));

          return reserved;
        }),
        (reserved) =>
          Effect.sync(() => {
            Arr.forEach(reserved, (id) => MutableHashSet.remove(deleting, id));
          }),
      );

    const sweep = Effect.gen(function* () {
      const before = (yield* Clock.currentTimeMillis) - Duration.toMillis(ORPHAN_AGE);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const reserved = yield* reserveOrphans(before);

          if (reserved.length === 0) return;

          // Re-check right before deleting that each reserved key is still an unheld orphan.
          const stillOrphans = yield* attempt(() =>
            Arr.filter(reserved, (id) => !MutableHashSet.has(held, id) && !isStoredSync(id)),
          );

          if (stillOrphans.length === 0) return;

          yield* Effect.catch(removeObjects(stillOrphans), (error) =>
            Effect.logWarning("manual: orphans not deleted, trying again later", error),
          );
        }),
      );

      const left = yield* attempt(() => db.sql.exec(`SELECT id ${ORPHANS} LIMIT 1`).toArray());

      if (left.length > 0) yield* armSweep;
    }).pipe(Effect.withSpan("R2Blobs.sweep"));

    const blobs = {
      stage,
      stageWithId,
      missing,
      load,
      storedSize,
      fitting,
      scheduleSweep: armSweep,
    };

    return { blobs, sweep };
  });

  static readonly layer = (options: R2BlobsOptions) => Layer.effect(this, this.make(options));

  /** The same, also as the port the service reads and writes its images through. */
  static readonly blobsLayer = (options: R2BlobsOptions) =>
    Layer.effect(
      Blobs,
      Effect.map(this, (r2) => r2.blobs),
    ).pipe(Layer.provideMerge(this.layer(options)));
}
