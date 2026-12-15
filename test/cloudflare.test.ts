import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer, ManagedRuntime, Option, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import { ChildProcess } from "effect/process";
import * as Str from "effect/String";
import { ManualApi } from "../src/api/handler.ts";
import { ServiceLayer } from "../src/api/layer.ts";
import { BlobStore, type R2BucketLike } from "../src/cloudflare/blobStore.ts";
import {
  durableObjectDatabaseLayer,
  type DurableObjectStorageLike,
} from "../src/cloudflare/durableObjectSql.ts";
import { ManualConfig, type ServiceConfig } from "../src/core/config.ts";
import { Database } from "../src/core/db.ts";
import { DispatchSettings } from "../src/core/dispatcher.ts";
import { NoHost, ThreadBinder, ThreadWaker } from "../src/core/host.ts";
import { jsonText } from "../src/core/json.ts";
import { Repository } from "../src/core/store.ts";
import { LIMITS } from "../src/protocol/device.ts";
import { Rasterizer } from "../src/render/rasterizer.ts";
import { pngInfo } from "../src/render/png.ts";
import { layoutSection } from "../src/render/render.ts";
import { durableObjectStorage, pngOfSize } from "./fixtures/memory.ts";

/**
 * The ports a Worker host needs, driven without node:http: the portable handler takes Web Requests,
 * the store runs on Durable-Object-shaped storage (no BEGIN, transactionSync only) and blobs fit an
 * R2-shaped bucket. The host itself (Worker entry, bindings, deploy) is not part of this.
 */

const ORIGIN = "https://manual.example";

const config: ServiceConfig = {
  publicBaseUrl: Option.some(ORIGIN),
  projects: [{ key: "locus", label: "Locus", hostProject: Option.none() }],
};

/** Another rasterizer than resvg: the portable layout, "drawn" as a blank PNG of its height. */
const BlankRasterizer = Layer.succeed(Rasterizer, {
  sectionPng: (input) =>
    Effect.sync(() => {
      const bytes = pngOfSize(64);
      const { height, svg } = layoutSection(input, "monospace");

      assert.match(svg, /data:image\/png;base64,iVBORw0KGgo/u);
      new DataView(bytes.buffer).setUint32(20, height);

      return bytes;
    }),
});

/** The service as a Worker composes it: storage binding and configuration in, no T3 anywhere. */
const workerLayer = (storage: DurableObjectStorageLike) => {
  const platform = Layer.mergeAll(
    Layer.succeed(ManualConfig, config),
    Layer.succeed(DispatchSettings, { intervalMs: 0, staleDispatchMs: 30_000 }),
    Layer.succeed(ThreadWaker, NoHost),
    Layer.succeed(ThreadBinder, NoHost),
    durableObjectDatabaseLayer(storage),
  );

  return ServiceLayer.pipe(Layer.provideMerge(BlankRasterizer), Layer.provideMerge(platform));
};

/** Runs `program` on a fresh Worker-shaped service, then releases it: the test's entry point. */
const inWorker = <A, E>(program: Effect.Effect<A, E, ManualApi | Repository | Database>) => {
  const runtime = ManagedRuntime.make(workerLayer(durableObjectStorage()));

  return runtime.runPromise(program).finally(() => runtime.dispose());
};

const send = (path: string, init: RequestInit) =>
  Effect.flatMap(ManualApi, (api) => api.handle(new Request(`${ORIGIN}${path}`, init)));

const bodyOf = <S extends Schema.Top & Schema.Decoder<unknown>>(response: Response, schema: S) =>
  Effect.flatMap(
    Effect.promise(() => response.json()),
    Schema.decodeUnknownEffect(schema),
  );

const Failure = Schema.Struct({ error: Schema.Struct({ code: Schema.String }) });

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const upload = (token: string, clientId: string, image: Uint8Array) =>
  Effect.gen(function* () {
    const form = new FormData();

    const meta = yield* jsonText({
      clientId,
      kind: "page",
      target: { pageKey: `pk_${clientId}`, projectKey: "locus" },
      page: { fileKind: "NOTE", page: 0 },
    });

    form.set("meta", meta);
    form.set("image", new Blob([image], { type: "image/png" }), "lasso.png");

    return yield* send("/v1/device/prompts", {
      method: "POST",
      headers: bearer(token),
      body: form,
    });
  });

const rpc = (token: string, name: string, args: Readonly<Record<string, Schema.Json>>) =>
  Effect.gen(function* () {
    const body = yield* jsonText({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });

    return yield* send("/mcp", {
      method: "POST",
      headers: { ...bearer(token), "content-type": "application/json", origin: ORIGIN },
      body,
    });
  });

/** Pairs a tablet and creates an agent token, both over the portable surface. */
const credentials = Effect.gen(function* () {
  const store = yield* Repository;
  const { code } = store.createPairingCode();
  const body = yield* jsonText({ code, deviceName: "Nomad" });
  const response = yield* send("/v1/pair", { method: "POST", body });
  const paired = yield* bodyOf(response, Schema.Struct({ token: Schema.String }));

  return { device: paired.token, agent: store.createAgentToken("worker-agent").token };
});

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

  it("loads no native module and no Node built-in but node:crypto", () =>
    Effect.gen(function* () {
      const script = fileURLToPath(new URL("./fixtures/portableImports.ts", import.meta.url));

      const child = yield* ChildProcess.make(process.execPath, [script], {
        forceKillAfter: "5 seconds",
      });

      const output = yield* child.stdout.pipe(Stream.decodeText, Stream.mkString);
      const imports = Str.split(output, "\n");
      const other = Arr.filter(imports, (name) => !/^effect(?:\/|$)/u.test(name));

      assert.ok(Arr.contains(imports, "effect"), "the graph was loaded");
      assert.deepEqual(other, ["node:crypto"]);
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

        assert.equal(db.get<{ v: number }>("SELECT max(version) AS v FROM schema_version")?.v, 4);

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

describe("R2 blob port", () => {
  const bucket = () => {
    const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();

    const binding: R2BucketLike = {
      put: (key, value, options) => {
        objects.set(key, { bytes: value, contentType: options.httpMetadata.contentType });

        return Promise.resolve({ key });
      },
      get: (key) => {
        const found = objects.get(key);

        return Promise.resolve(
          found === undefined
            ? null
            : {
                httpMetadata: { contentType: found.contentType },
                arrayBuffer: () => Promise.resolve(new Uint8Array(found.bytes).buffer),
              },
        );
      },
    };

    return { objects, binding };
  };

  it("keeps a 10 MiB image with its type, refuses a larger one before R2, and reports a miss", () => {
    const { binding, objects } = bucket();

    const runtime = ManagedRuntime.make(BlobStore.layer(binding));

    return runtime
      .runPromise(
        Effect.gen(function* () {
          const blobs = yield* BlobStore;
          const image = pngOfSize(LIMITS.imageBytes);

          yield* blobs.put("blob-1", { bytes: image, mime: "image/png" });

          const found = yield* blobs.get("blob-1");
          const stored = Option.getOrThrow(found);

          assert.equal(stored.mime, "image/png");
          assert.equal(stored.bytes.byteLength, LIMITS.imageBytes);

          const tooBig = { bytes: pngOfSize(LIMITS.imageBytes + 1), mime: "image/png" };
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
    const { binding } = bucket();

    const refusing: R2BucketLike = { ...binding, put: () => Promise.resolve(null) };
    const runtime = ManagedRuntime.make(BlobStore.layer(refusing));

    return runtime
      .runPromise(
        Effect.gen(function* () {
          const blobs = yield* BlobStore;
          const blob = { bytes: pngOfSize(64), mime: "image/png" };
          const failure = yield* Effect.flip(blobs.put("blob-1", blob));

          assert.deepEqual([failure.status, failure.code], [503, "blob_store_unavailable"]);
        }),
      )
      .finally(() => runtime.dispose());
  });
});
