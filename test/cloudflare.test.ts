import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { Effect, Option, Order, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import { ChildProcess } from "effect/process";
import * as Str from "effect/String";
import { Blobs, uploadedImage } from "../src/core/blobs.ts";
import { Database, first } from "../src/core/sql.ts";
import { sha256 } from "../src/core/ids.ts";
import { LIMITS } from "../src/protocol/device.ts";
import { pngInfo } from "../src/render/png.ts";
import { pngOfSize } from "./fixtures/memory.ts";
import { MIGRATION_RECORDS } from "./fixtures/sqlite.ts";
import {
  bearer,
  bodyOf,
  credentials,
  Failure,
  inWorker,
  rpc,
  send,
  upload,
  workerHost,
} from "./fixtures/worker.ts";

/**
 * The ports a Worker host needs, driven without node:http: the portable handler takes Web Requests,
 * the store runs on Durable-Object-shaped storage (no BEGIN, transactionSync only) and blobs fit an
 * R2-shaped bucket. The host itself (Worker entry, bindings, deploy) is apps/cloud.
 */

describe("Worker-shaped service (no node:http, Durable Object storage)", () => {
  it("serves the device and MCP surface; a 10 MiB image passes and one byte more is refused", () =>
    inWorker(
      Effect.gen(function* () {
        const tokens = yield* credentials;
        const accepted = yield* upload(tokens.device, "worker-0001", pngOfSize(LIMITS.imageBytes));

        assert.equal(accepted.status, 202);

        const prompt = yield* bodyOf(
          accepted,
          Schema.Struct({ prompt: Schema.Struct({ id: Schema.String, sessionId: Schema.String }) }),
        );

        const refused = yield* upload(
          tokens.device,
          "worker-0002",
          pngOfSize(LIMITS.imageBytes + 1),
        );

        assert.equal(refused.status, 413);
        assert.equal((yield* bodyOf(refused, Failure)).error.code, "image_too_large");

        const read = yield* rpc(tokens.agent, "manual_annotations", {
          sessionId: prompt.prompt.sessionId,
        });

        const Result = Schema.Struct({
          result: Schema.Struct({
            content: Schema.Array(Schema.Struct({ type: Schema.String })),
          }),
        });

        const { result } = yield* bodyOf(read, Result);

        assert.equal(Arr.filter(result.content, (item) => item.type === "image").length, 1);

        const image = yield* send(`/v1/device/prompts/${prompt.prompt.id}/image`, {
          headers: bearer(tokens.device),
        });

        const bytes = yield* Effect.promise(() => image.arrayBuffer());

        assert.equal(bytes.byteLength, LIMITS.imageBytes);
        assert.equal(image.headers.get("x-content-type-options"), "nosniff");
      }),
    ));

  it("renders a section through the platform's own rasterizer, with the note embedded", () =>
    inWorker(
      Effect.gen(function* () {
        const tokens = yield* credentials;
        const sent = yield* upload(tokens.device, "worker-0003", pngOfSize(64));

        const { prompt } = yield* bodyOf(
          sent,
          Schema.Struct({ prompt: Schema.Struct({ id: Schema.String, sessionId: Schema.String }) }),
        );

        const published = yield* rpc(tokens.agent, "manual_publish", {
          sessionId: prompt.sessionId,
          title: "Plan",
          sections: [{ id: "one", title: "One", body: `![note](annotation:${prompt.id})` }],
        });

        const { result } = yield* bodyOf(
          published,
          Schema.Struct({
            result: Schema.Struct({
              structuredContent: Schema.Struct({ documentId: Schema.String }),
            }),
          }),
        );

        const section = yield* send(
          `/v1/device/documents/${result.structuredContent.documentId}/revisions/1/sections/one.png`,
          { headers: bearer(tokens.device) },
        );

        const bytes = yield* Effect.promise(() => section.arrayBuffer());
        const info = Option.getOrThrow(pngInfo(new Uint8Array(bytes)));

        assert.equal(section.status, 200);
        assert.ok(info.height > 512, `the layout holds the note (${info.height} px)`);
      }),
    ));

  it("reads a body sent in 200,000 one-byte chunks, and refuses a chunked one over the limit", () =>
    inWorker(
      Effect.gen(function* () {
        const tokens = yield* credentials;
        const call = `${Str.repeat(200_000)(" ")}{"jsonrpc":"2.0","id":7,"method":"ping"}`;

        const post = (body: Iterable<Uint8Array>) =>
          send("/mcp", {
            method: "POST",
            headers: bearer(tokens.agent),
            body: ReadableStream.from(body),
            duplex: "half",
          });

        const bytes = new TextEncoder().encode(call);
        const chunks = Arr.makeBy(bytes.byteLength, (index) => bytes.subarray(index, index + 1));
        const accepted = yield* post(chunks);
        const answer = yield* bodyOf(accepted, Schema.Struct({ id: Schema.Finite }));

        assert.equal(answer.id, 7);

        const block = new Uint8Array(64 * 1024);
        const refused = yield* post(Arr.replicate(block, LIMITS.jsonBytes / block.byteLength + 1));

        assert.equal(refused.status, 413);
        assert.equal((yield* bodyOf(refused, Failure)).error.code, "payload_too_large");
      }),
    ));

  it("releases the body of a request refused before reading it", () =>
    inWorker(
      Effect.gen(function* () {
        const released = Promise.withResolvers<void>();

        const refused = yield* send("/mcp", {
          method: "POST",
          body: new ReadableStream({ cancel: () => released.resolve() }),
          duplex: "half",
        });

        assert.equal(refused.status, 401);
        yield* Effect.promise(() => released.promise);
      }),
    ));

  it("loads no native module and no Node built-in but node:crypto, and the skill's text", () =>
    Effect.gen(function* () {
      const script = fileURLToPath(new URL("./fixtures/portableImports.ts", import.meta.url));

      const child = yield* ChildProcess.make(process.execPath, [script], {
        forceKillAfter: "5 seconds",
      });

      const output = yield* child.stdout.pipe(Stream.decodeText, Stream.mkString);
      const imports = Str.split(output, "\n");
      const other = Arr.filter(imports, (name) => !/^effect(?:\/|$)/u.test(name));

      assert.ok(Arr.contains(imports, "effect"), "the graph was loaded");
      // `#manual-skill` (package.json) is the SKILL.md text the platform gives: a Text module in a
      // Worker (apps/cloud/test/skills.test.ts), the file read by a test fixture on Node.
      assert.deepEqual(Arr.sort(other, Order.String), ["#manual-skill", "node:crypto"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise));

  it("keeps the two credentials apart and stores neither in clear", () =>
    inWorker(
      Effect.gen(function* () {
        const tokens = yield* credentials;
        const asAgent = yield* rpc(tokens.device, "manual_list", {});
        const asDevice = yield* send("/v1/device/projects", { headers: bearer(tokens.agent) });
        const device = yield* send("/v1/device/projects", { headers: bearer(tokens.device) });
        const anonymous = yield* send("/v1/device/projects", {});

        assert.deepEqual(
          [asAgent.status, asDevice.status, device.status, anonymous.status],
          [401, 401, 200, 401],
        );

        const db = yield* Database;

        const rows = db.sql
          .exec<{ token_hash: string }>("SELECT token_hash FROM credentials")
          .toArray();

        const hashes = Arr.map(rows, (row) => row.token_hash);

        assert.equal(hashes.length, 2);
        assert.ok(!Arr.contains(hashes, tokens.device) && !Arr.contains(hashes, tokens.agent));
      }),
    ));

  it("rolls back a failed transaction, nested ones included, without BEGIN", () =>
    inWorker(
      Effect.gen(function* () {
        const db = yield* Database;

        const count = () =>
          first(db.sql.exec<{ n: number }>("SELECT count(*) AS n FROM pairing_codes"))?.n;

        const insert = (hash: string) =>
          db.sql.exec(
            "INSERT INTO pairing_codes (code_hash, expires_at, created_at) VALUES (?, 1, 1)",
            hash,
          );

        assert.equal(
          first(db.sql.exec<{ v: number }>("SELECT max(version) AS v FROM schema_version"))?.v,
          MIGRATION_RECORDS.length,
        );

        assert.throws(() =>
          db.transactionSync(() => {
            insert("outer");

            db.transactionSync(() => insert("inner"));
            throw new Error("abort");
          }),
        );

        assert.equal(count(), 0);

        db.transactionSync(() => db.transactionSync(() => insert("kept")));
        assert.equal(count(), 1);
      }),
    ));
});

const imageOfSize = (size: number) =>
  uploadedImage({ bytes: pngOfSize(size), width: 1, height: 1 });

/** How many rows each table has. */
const rows = (...tables: ReadonlyArray<"blobs" | "r2_objects">) =>
  Effect.map(Database, (db) =>
    Arr.map(tables, (table) => db.sql.exec(`SELECT * FROM ${table}`).toArray().length),
  );

describe("R2 object store", () => {
  it("keeps a 10 MiB image with its type, refuses a larger one before R2, and reports a miss", () => {
    const host = workerHost();

    return inWorker(
      Effect.scoped(
        Effect.gen(function* () {
          const blobs = yield* Blobs;
          const staged = yield* blobs.stage(imageOfSize(LIMITS.imageBytes));
          const [stored] = Arr.fromIterable(host.bucket.objects.values());

          assert.equal(stored?.contentType, "image/png");

          const found = yield* blobs.load(staged);

          assert.equal(Option.getOrThrow(found).byteLength, LIMITS.imageBytes);

          const writes = host.bucket.calls.put;
          const refused = yield* Effect.flip(blobs.stage(imageOfSize(LIMITS.imageBytes + 1)));

          assert.deepEqual([refused.status, refused.code], [413, "image_too_large"]);
          assert.deepEqual([host.bucket.objects.size, host.bucket.calls.put], [1, writes]);

          const missing = yield* blobs.load({ ...staged, id: "blob-missing" });

          assert.ok(Option.isNone(missing));
        }),
      ),
      host,
    );
  });

  it("fails when R2 answers null: the object was not written, and nothing refers to it", () => {
    const host = workerHost();

    host.bucket.refuseNext(3);

    return inWorker(
      Effect.gen(function* () {
        const blobs = yield* Blobs;
        const failure = yield* blobs.stage(imageOfSize(64)).pipe(Effect.scoped, Effect.flip);

        assert.deepEqual([failure.status, failure.code], [503, "blob_store_unavailable"]);
        assert.match(failure.message, /did not write/u);
        assert.deepEqual([host.bucket.calls.put, host.bucket.objects.size], [3, 0]);

        const [blobRows] = yield* rows("blobs");

        assert.equal(blobRows, 0);

        // One null is a blip: the next attempt writes it.
        host.bucket.refuseNext(1);
        yield* Effect.scoped(blobs.stage(imageOfSize(64)));
        assert.equal(host.bucket.calls.put, 5);
      }),
      host,
    );
  });

  it("answers 503 while R2 fails a put or a get, and keeps no object without its row", () => {
    const host = workerHost();

    return inWorker(
      Effect.gen(function* () {
        const blobs = yield* Blobs;

        host.bucket.failNext("put", 3);
        const down = yield* blobs.stage(imageOfSize(64)).pipe(Effect.scoped, Effect.flip);

        assert.deepEqual([down.status, down.code], [503, "blob_store_unavailable"]);
        assert.deepEqual([host.bucket.calls.put, host.bucket.objects.size], [3, 0]);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const staged = yield* blobs.stage(imageOfSize(64));

            host.bucket.failNext("get", 3);
            const unread = yield* Effect.flip(blobs.load(staged));

            assert.deepEqual([unread.status, unread.code], [503, "blob_store_unavailable"]);
            assert.equal(host.bucket.calls.get, 3);

            const read = yield* blobs.load(staged);

            assert.ok(Option.isSome(read));
          }),
        );

        // Its request ended without a row: the object is deleted at once, not left as an orphan.
        assert.equal(host.bucket.objects.size, 0);

        const [blobRows] = yield* rows("blobs");

        assert.equal(blobRows, 0);
      }),
      host,
    );
  });

  it("refuses bytes whose digest does not match, and leaves neither row nor object", () => {
    const host = workerHost();

    return inWorker(
      Effect.gen(function* () {
        const blobs = yield* Blobs;
        const image = { ...imageOfSize(64), sha256: sha256(pngOfSize(65)) };
        const failure = yield* blobs.stage(image).pipe(Effect.scoped, Effect.flip);

        assert.deepEqual([failure.status, failure.code], [503, "blob_store_unavailable"]);
        assert.equal(host.bucket.calls.put, 3, "a refused write is tried three times");
        assert.equal(host.bucket.objects.size, 0);

        // Only the record of the attempt stays, for the alarm's sweep.
        const [blobRows, records] = yield* rows("blobs", "r2_objects");

        assert.deepEqual([blobRows, records], [0, 1]);
      }),
      host,
    );
  });
});
