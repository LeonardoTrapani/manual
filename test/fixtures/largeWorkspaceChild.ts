// Child process launched with `--max-old-space-size=64` to prove streaming backup and restore
// handle a workspace strictly larger than the allowed V8 heap (~77 MiB of PNG blobs in 64 MiB).

import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Layer, ManagedRuntime, Option, Path } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { BlobStore, type R2BucketLike } from "../../src/cloudflare/blobStore.ts";
import { durableObjectDatabaseLayer } from "../../src/cloudflare/durableObjectSql.ts";
import { R2Blobs } from "../../src/cloudflare/r2Blobs.ts";
import { uploadedImage } from "../../src/core/blobs.ts";
import { ManualConfig } from "../../src/core/config.ts";
import { Database } from "../../src/core/db.ts";
import { canonicalJson, sha256 } from "../../src/core/ids.ts";
import { Repository } from "../../src/core/store.ts";
import { WorkspaceBackup } from "../../src/files/backup.ts";
import { durableObjectStorage } from "./memory.ts";
import { memoryAlarm } from "./r2.ts";

/** Deterministic PRNG (xorshift32) so PNGs are incompressible without importing node:crypto. */
const fillPseudoRandom = (target: Uint8Array, seedStart: number): void => {
  let state = seedStart | 1;

  for (let i = 0; i < target.byteLength; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    target[i] = state & 0xff;
  }
};

/** Builds a valid, incompressible ~4.5 MiB grayscale PNG (stored zlib blocks). */
const incompressiblePng = (width: number, height: number, seed: number): Uint8Array => {
  const rowBytes = width + 1;
  const rawLen = rowBytes * height;
  const maxBlock = 65_535;
  const blockCount = Math.ceil(rawLen / maxBlock);
  const idatLen = 2 + rawLen + blockCount * 5 + 4;
  const idat = new Uint8Array(idatLen);
  let pos = 0;

  idat[pos++] = 0x78;
  idat[pos++] = 0x01;

  let s1 = 1;
  let s2 = 0;
  let remaining = rawLen;
  let blockIndex = 0;

  while (remaining > 0) {
    const take = Math.min(maxBlock, remaining);
    const isFinal = remaining === take ? 1 : 0;

    idat[pos++] = isFinal;
    idat[pos++] = take & 0xff;
    idat[pos++] = (take >>> 8) & 0xff;
    idat[pos++] = ~take & 0xff;
    idat[pos++] = (~take >>> 8) & 0xff;

    const chunk = new Uint8Array(take);

    fillPseudoRandom(chunk, seed * 997 + blockIndex * 31 + 1);
    blockIndex += 1;

    for (let i = 0; i < take; i += 1) {
      const globalPos = rawLen - remaining + i;

      if (globalPos % rowBytes === 0) chunk[i] = 0;
      s1 = (s1 + (chunk[i] ?? 0)) % 65521;
      s2 = (s2 + s1) % 65521;
    }

    idat.set(chunk, pos);
    pos += take;
    remaining -= take;
  }

  const adler = ((s2 << 16) | s1) >>> 0;

  new DataView(idat.buffer, pos, 4).setUint32(0, adler, false);

  const makeChunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.byteLength);
    const view = new DataView(out.buffer);

    view.setUint32(0, data.byteLength, false);
    out[4] = Option.getOrElse(Str.charCodeAt(0)(type), () => 0);
    out[5] = Option.getOrElse(Str.charCodeAt(1)(type), () => 0);
    out[6] = Option.getOrElse(Str.charCodeAt(2)(type), () => 0);
    out[7] = Option.getOrElse(Str.charCodeAt(3)(type), () => 0);
    out.set(data, 8);
    view.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)) >>> 0, false);

    return out;
  };

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);

  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 0;

  const sig = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  const c1 = makeChunk("IHDR", ihdr);
  const c2 = makeChunk("IDAT", idat);
  const c3 = makeChunk("IEND", new Uint8Array(0));
  const full = new Uint8Array(sig.byteLength + c1.byteLength + c2.byteLength + c3.byteLength);
  let off = 0;

  for (const part of [sig, c1, c2, c3]) {
    full.set(part, off);
    off += part.byteLength;
  }

  return full;
};

const nodeRuntime = ManagedRuntime.make(NodeServices.layer);

/** Object reads of every disk bucket: what a download made storage do. */
const reads = { count: 0 };

/** ArrayBuffer memory now, after a full collection when the process allows one. */
const arrayBuffers = () => {
  globalThis.gc?.();

  return process.memoryUsage().arrayBuffers;
};

/** Disk-backed R2BucketLike so 77+ MiB of blobs live on disk rather than V8 heap. */
const diskBucket = (dir: string): R2BucketLike => {
  const fileFor = (key: string) =>
    Effect.map(Path.Path, (path) => path.join(dir, Str.replace(/[^A-Za-z0-9._-]/gu, "_")(key)));

  return {
    put: (key, value, options) => {
      if (sha256(value) !== options.sha256) return Promise.reject(new Error("sha256 mismatch"));

      return nodeRuntime.runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const target = yield* fileFor(key);

          yield* fs.makeDirectory(dir, { recursive: true });
          yield* fs.writeFile(target, value);

          return { key };
        }),
      );
    },
    get: (key) => {
      reads.count += 1;

      return nodeRuntime.runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const target = yield* fileFor(key);
          const buf = yield* Effect.option(fs.readFile(target));

          if (Option.isNone(buf)) return null;

          const data = buf.value;

          return {
            httpMetadata: { contentType: "image/png" },
            arrayBuffer: () => Promise.resolve(new Uint8Array(data).buffer),
          };
        }),
      );
    },
    head: (key) =>
      nodeRuntime.runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const target = yield* fileFor(key);
          const found = yield* Effect.orElseSucceed(fs.exists(target), () => false);

          return found ? {} : null;
        }),
      ),
    delete: (keys) =>
      nodeRuntime.runPromise(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;

          yield* Effect.forEach(
            keys,
            (key) =>
              Effect.gen(function* () {
                const target = yield* fileFor(key);

                yield* Effect.ignore(fs.remove(target, { force: true }));
              }),
            { concurrency: 1 },
          );
        }),
      ),
  };
};

const makeWorkspaceLayer = (bucketDir: string, spacePrefix: string) => {
  const storage = durableObjectStorage();
  const alarm = memoryAlarm();
  const bucket = diskBucket(bucketDir);

  const blobs = R2Blobs.blobsLayer({ prefix: spacePrefix, alarm }).pipe(
    Layer.provide(BlobStore.layer(bucket)),
    Layer.provideMerge(durableObjectDatabaseLayer(storage)),
  );

  const config = Layer.succeed(ManualConfig, {
    publicBaseUrl: Option.none(),
    projects: [{ key: "locus", label: "Locus", hostProject: Option.none() }],
  });

  return WorkspaceBackup.layer.pipe(
    Layer.provideMerge(Repository.layer),
    Layer.provideMerge(Layer.merge(config, blobs)),
  );
};

const tmpRoot = await nodeRuntime.runPromise(
  Effect.flatMap(FileSystem.FileSystem, (fs) =>
    fs.makeTempDirectory({ prefix: "manual-large-ws-" }),
  ),
);

const [srcDir, dstDir] = await nodeRuntime.runPromise(
  Effect.map(Path.Path, (path) => [path.join(tmpRoot, "r2-src"), path.join(tmpRoot, "r2-dst")]),
);

try {
  const srcRuntime = ManagedRuntime.make(makeWorkspaceLayer(srcDir, "spaces/SRC/blobs/"));

  const dstRuntime = ManagedRuntime.make(makeWorkspaceLayer(dstDir, "spaces/DST/blobs/"));

  try {
    const BLOB_COUNT = 18;
    const indices = Arr.makeBy(BLOB_COUNT, (index) => index);
    const expectedDigests: Array<readonly [id: string, sha256: string, size: number]> = [];
    let totalBlobBytes = 0;

    await srcRuntime.runPromise(
      Effect.gen(function* () {
        const store = yield* Repository;
        const r2 = yield* R2Blobs;

        yield* Effect.forEach(
          indices,
          (i) =>
            Effect.gen(function* () {
              const png = incompressiblePng(2048, 2200, i + 1);

              totalBlobBytes += png.byteLength;

              const staged = yield* r2.blobs.stage(
                uploadedImage({ bytes: png, width: 2048, height: 2200 }),
              );

              const res = store.createPrompt({
                deviceId: "dev_large",
                meta: {
                  clientId: `large-prompt-${Str.padStart(4, "0")(String(i))}`,
                  kind: "page",
                  target: { pageKey: `pk_large_${i}`, projectKey: "locus" },
                  page: { fileKind: "NOTE", page: 0, width: 2048, height: 2200 },
                },
                ink: Option.some(`{"stroke":${i},"raw":   [1, 2, 3]}`),
                image: staged,
                page: Option.none(),
              });

              expectedDigests.push([res.prompt.id, staged.sha256, png.byteLength]);
            }),
          { concurrency: 1 },
        );
      }).pipe(Effect.scoped),
    );

    assert.ok(
      totalBlobBytes > 75 * 1024 * 1024,
      `workspace must exceed 75 MiB (got ${totalBlobBytes})`,
    );

    // A client that reads up to the first image and stops: storage is read no further, and memory
    // stays flat.
    const idleBefore = arrayBuffers();

    reads.count = 0;

    const paused = await srcRuntime.runPromise(
      Effect.flatMap(WorkspaceBackup, (service) => service.backupStream),
    );

    const pausedReader = paused.getReader();

    while (reads.count === 0) {
      const next = await pausedReader.read();

      assert.ok(!next.done, "the backup ended before any image was read");
    }

    await nodeRuntime.runPromise(Effect.sleep("1 second"));

    const pausedReads = reads.count;
    const pausedArrayBufferBytes = arrayBuffers() - idleBefore;

    await pausedReader.cancel();
    await nodeRuntime.runPromise(Effect.sleep("500 millis"));

    const readsAfterCancel = reads.count - pausedReads;

    reads.count = 0;

    const backupStream = await srcRuntime.runPromise(
      Effect.flatMap(WorkspaceBackup, (service) => service.backupStream),
    );

    let streamedZipBytes = 0;
    let peakHeap = process.memoryUsage().heapUsed;
    let peakArrayBuffers = idleBefore;
    let chunks = 0;

    const metered = backupStream.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          streamedZipBytes += chunk.byteLength;
          const memory = process.memoryUsage();

          if (memory.heapUsed > peakHeap) peakHeap = memory.heapUsed;

          // Live ArrayBuffers, garbage collected first: every 64 chunks, about 4 MiB.
          chunks += 1;

          if (chunks % 64 === 0) peakArrayBuffers = Math.max(peakArrayBuffers, arrayBuffers());
          controller.enqueue(chunk);
        },
      }),
    );

    const restored = await dstRuntime.runPromise(
      Effect.flatMap(WorkspaceBackup, (service) => service.restore(metered)),
    );

    const backupReads = reads.count;

    assert.equal(restored.counts.prompts, BLOB_COUNT);
    assert.equal(restored.counts.blobs, BLOB_COUNT);
    assert.equal(restored.counts.ink, BLOB_COUNT);

    await dstRuntime.runPromise(
      Effect.gen(function* () {
        const db = yield* Database;
        const r2 = yield* R2Blobs;

        yield* Effect.forEach(
          expectedDigests,
          ([promptId, expectedSha, expectedSize], i) =>
            Effect.gen(function* () {
              const row = db.get<{ image_blob_id: string; ink_json: string }>(
                "SELECT image_blob_id, ink_json FROM prompts WHERE id = ?",
                promptId,
              );

              assert.ok(row !== undefined, `missing prompt ${promptId}`);
              assert.equal(row.ink_json, `{"stroke":${i},"raw":   [1, 2, 3]}`);

              const blob = db.get<{ id: string; mime: string; inline: Uint8Array }>(
                "SELECT id, mime, bytes AS inline FROM blobs WHERE id = ?",
                row.image_blob_id,
              );

              assert.ok(blob !== undefined);
              const loaded = yield* r2.blobs.load(blob);
              const bytes = Option.getOrThrow(loaded);

              assert.equal(bytes.byteLength, expectedSize);
              assert.equal(sha256(bytes), expectedSha);
            }),
          { concurrency: 1 },
        );
      }),
    );

    process.stdout.write(
      `${canonicalJson({
        ok: true,
        blobCount: BLOB_COUNT,
        totalBlobBytes,
        streamedZipBytes,
        peakHeapBytes: peakHeap,
        peakArrayBufferBytes: peakArrayBuffers - idleBefore,
        pausedReads,
        pausedArrayBufferBytes,
        readsAfterCancel,
        backupReads,
      })}\n`,
    );
  } finally {
    await srcRuntime.dispose();
    await dstRuntime.dispose();
  }
} finally {
  await nodeRuntime.runPromise(
    Effect.flatMap(FileSystem.FileSystem, (fs) =>
      Effect.ignore(fs.remove(tmpRoot, { recursive: true, force: true })),
    ),
  );
  await nodeRuntime.dispose();
}
