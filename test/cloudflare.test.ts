import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { Effect, ManagedRuntime, Option, Order, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import { ChildProcess } from "effect/process";
import * as Str from "effect/String";
import { BlobStore, type R2BucketLike } from "../src/cloudflare/blobStore.ts";
import { Database } from "../src/core/db.ts";
import { sha256 } from "../src/core/ids.ts";
import { LIMITS } from "../src/protocol/device.ts";
import { pngInfo } from "../src/render/png.ts";
import { pngOfSize } from "./fixtures/memory.ts";
import { memoryBucket } from "./fixtures/r2.ts";
import {
  bearer,
  bodyOf,
  credentials,
  Failure,
  inWorker,
  rpc,
  send,
  upload,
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
        const rows = db.all<{ token_hash: string }>("SELECT token_hash FROM credentials");
        const hashes = Arr.map(rows, (row) => row.token_hash);

        assert.equal(hashes.length, 2);
        assert.ok(!Arr.contains(hashes, tokens.device) && !Arr.contains(hashes, tokens.agent));
      }),
    ));

  it("rolls back a failed transaction, nested ones included, without BEGIN", () =>
    inWorker(
      Effect.gen(function* () {
        const db = yield* Database;
        const count = () => db.get<{ n: number }>("SELECT count(*) AS n FROM pairing_codes")?.n;

        const insert = (hash: string) =>
          db.run(
            "INSERT INTO pairing_codes (code_hash, expires_at, created_at) VALUES (?, 1, 1)",
            hash,
          );

        assert.equal(db.get<{ v: number }>("SELECT max(version) AS v FROM schema_version")?.v, 13);

        assert.throws(() =>
          db.tx(() => {
            insert("outer");

            db.tx(() => insert("inner"));
            throw new Error("abort");
          }),
        );

        assert.equal(count(), 0);

        db.tx(() => db.tx(() => insert("kept")));
        assert.equal(count(), 1);
      }),
    ));
});

const pngObject = (bytes: Uint8Array) => ({ bytes, mime: "image/png", sha256: sha256(bytes) });

describe("R2 object store", () => {
  it("keeps a 10 MiB image with its type, refuses a larger one before R2, and reports a miss", () => {
    const { binding, objects } = memoryBucket();

    const runtime = ManagedRuntime.make(BlobStore.layer(binding));

    return runtime
      .runPromise(
        Effect.gen(function* () {
          const blobs = yield* BlobStore;
          const image = pngOfSize(LIMITS.imageBytes);

          yield* blobs.put("blob-1", pngObject(image));

          const found = yield* blobs.get("blob-1");
          const stored = Option.getOrThrow(found);

          assert.equal(stored.mime, "image/png");
          assert.equal(stored.bytes.byteLength, LIMITS.imageBytes);

          const tooBig = pngObject(pngOfSize(LIMITS.imageBytes + 1));
          const refused = yield* Effect.flip(blobs.put("blob-2", tooBig));

          assert.deepEqual([refused.status, refused.code], [413, "image_too_large"]);
          assert.equal(objects.size, 1);
          const missing = yield* blobs.get("blob-2");

          assert.ok(Option.isNone(missing));
        }),
      )
      .finally(() => runtime.dispose());
  });

  it("fails when R2 answers null: the object was not written", () => {
    const { binding } = memoryBucket();

    const refusing: R2BucketLike = { ...binding, put: () => Promise.resolve(null) };
    const runtime = ManagedRuntime.make(BlobStore.layer(refusing));

    return runtime
      .runPromise(
        Effect.gen(function* () {
          const blobs = yield* BlobStore;
          const failure = yield* Effect.flip(blobs.put("blob-1", pngObject(pngOfSize(64))));

          assert.deepEqual([failure.status, failure.code], [503, "blob_store_unavailable"]);
        }),
      )
      .finally(() => runtime.dispose());
  });
});
