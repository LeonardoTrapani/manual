import assert from "node:assert/strict";
import { once } from "node:events";
import { connect, type AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { NodeHttpClient } from "@effect/platform-node";
import { Context, Deferred, Effect, Fiber, Layer, Option, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as Str from "effect/String";
import { ManualApi } from "../src/api/handler.ts";
import { NodeRequests, nodeServer } from "../src/http.ts";
import { LIMITS } from "../src/protocol/device.ts";
import { startHarness } from "./helpers.ts";

/**
 * Request bodies over real sockets: what the service refuses is answered while the client is still
 * sending, and what nobody reads stays with the client instead of filling the server's memory.
 */

const BLOCK = new Uint8Array(64 * 1024);

const Failure = Schema.Struct({ error: Schema.Struct({ code: Schema.String }) });

/** One connection, kept alive: a second request only goes through when the first one is over. */
const oneConnection = NodeHttpClient.layerNodeHttpOptions({ keepAlive: true, maxSockets: 1 });

const harness = Effect.acquireRelease(
  Effect.promise(() => startHarness({ host: "none" })),
  (h) => Effect.promise(() => h.close()),
);

const blocks = (count: number) => Stream.fromIterable(Arr.replicate(BLOCK, count));

const multipart = { contentType: "multipart/form-data; boundary=x" };

/** The status and error code a refused request gets. */
const refusal = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.execute(request);
    const body = yield* HttpClientResponse.schemaBodyJson(Failure)(response);

    return [response.status, body.error.code];
  }).pipe(Effect.scoped);

describe("request bodies over node:http", () => {
  it("answers 413 to a body over the limit, chunked or declared", () =>
    Effect.gen(function* () {
      const h = yield* harness;
      const count = LIMITS.uploadBytes / BLOCK.byteLength + 8;

      const upload = HttpClientRequest.post(`${h.url}/v1/device/prompts`).pipe(
        HttpClientRequest.bearerToken(h.deviceToken),
      );

      const chunked = HttpClientRequest.bodyStream(blocks(count), multipart);

      const declared = HttpClientRequest.bodyStream(blocks(count), {
        ...multipart,
        contentLength: count * BLOCK.byteLength,
      });

      const small = HttpClientRequest.bodyStream(blocks(1), multipart);

      const answers = yield* Effect.forEach(
        [chunked(upload), declared(upload), small(upload)],
        refusal,
        { concurrency: 1 },
      );

      assert.deepEqual(answers, [
        [413, "payload_too_large"],
        [413, "payload_too_large"],
        [400, "invalid_multipart"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(oneConnection), Effect.runPromise));

  it("takes in what it refuses: a client that only reads after sending gets its answers in order", () =>
    Effect.gen(function* () {
      const h = yield* harness;
      const { hostname, port } = new URL(h.url);
      const length = LIMITS.uploadBytes + 8 * BLOCK.byteLength;

      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => connect(Number(port), hostname)),
        (open) => Effect.sync(() => open.destroy()),
      );

      const head = (path: string, token: string) =>
        `POST ${path} HTTP/1.1\r\nHost: manual\r\nAuthorization: Bearer ${token}\r\nContent-Type: multipart/form-data; boundary=x\r\nContent-Length: ${length}\r\n\r\n`;

      // One connection, not read at all until the last byte is out: a refusal that left the body in
      // the socket would stop here.
      socket.write(head("/v1/device/prompts", h.deviceToken));
      socket.write(new Uint8Array(length));
      socket.write(head("/v1/device/prompts", "wrong"));
      socket.write(new Uint8Array(length));

      yield* Effect.callback<void>((resume) => {
        socket.write("GET /v1/health HTTP/1.1\r\nHost: manual\r\nConnection: close\r\n\r\n", () =>
          resume(Effect.void),
        );
      });

      const answers = yield* Effect.promise(() => socket.setEncoding("latin1").toArray());
      const statuses = Str.matchAll(/HTTP\/1\.1 (\d+)/gu)(Arr.join(answers, ""));

      assert.deepEqual(
        Arr.map(Arr.fromIterable(statuses), ([, status]) => status),
        ["413", "401", "200"],
      );
    }).pipe(Effect.scoped, Effect.runPromise));

  it("answers a request refused before its body is read, and discards the body", () =>
    Effect.gen(function* () {
      const h = yield* harness;
      const body = HttpClientRequest.bodyStream(blocks(512), multipart);

      const answers = yield* Effect.forEach(
        ["/v1/device/prompts", "/nowhere"],
        (path) => HttpClientRequest.post(`${h.url}${path}`).pipe(body, refusal),
        { concurrency: 1 },
      );

      assert.deepEqual(answers, [
        [401, "unauthorized"],
        [404, "not_found"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(oneConnection), Effect.runPromise));

  it("stays up when a client goes away in the middle of its body", () =>
    Effect.gen(function* () {
      const h = yield* harness;
      const arrived = once(h.app.server, "request");

      const leaving = yield* HttpClientRequest.post(`${h.url}/v1/device/prompts`).pipe(
        HttpClientRequest.bearerToken(h.deviceToken),
        HttpClientRequest.bodyStream(Stream.concat(blocks(1), Stream.never), multipart),
        HttpClient.execute,
        Effect.forkChild,
      );

      yield* Effect.promise(() => arrived);
      yield* Fiber.interrupt(leaving);

      const health = yield* HttpClient.get(`${h.url}/v1/health`);

      assert.equal(health.status, 200);
    }).pipe(Effect.scoped, Effect.provide(oneConnection), Effect.runPromise));
});

const sizeOf = (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  sofar: number,
): Effect.Effect<number> =>
  Effect.flatMap(
    Effect.promise(() => reader.read()),
    (next) => (next.done ? Effect.succeed(sofar) : sizeOf(reader, sofar + next.value.byteLength)),
  );

/** A handler that answers a GET at once, and reads one chunk of a POST, then waits for `resume`. */
const slowReader = (resume: Deferred.Deferred<void>) =>
  Layer.succeed(ManualApi, {
    handle: (incoming) =>
      Effect.gen(function* () {
        const body = Option.fromNullOr(incoming.body);

        if (Option.isNone(body)) return new Response("pong");

        const reader = body.value.getReader();
        const first = yield* Effect.promise(() => reader.read());

        yield* Deferred.await(resume);

        const size = yield* sizeOf(reader, first.value?.byteLength ?? 0);

        return new Response(`${size}`);
      }),
  });

/** A Node server over `api` on a free loopback port, closed with the scope. */
const serving = (api: Layer.Layer<ManualApi>) =>
  Effect.gen(function* () {
    const services = yield* Layer.build(NodeRequests.layer.pipe(Layer.provide(api)));
    const { listener } = Context.get(services, NodeRequests);

    const server = yield* Effect.acquireRelease(
      Effect.sync(() => nodeServer(listener)),
      (running) =>
        Effect.sync(() => {
          running.close();
          running.closeAllConnections();
        }),
    );

    const listening = once(server, "listening");

    server.listen(0, "127.0.0.1");
    yield* Effect.promise(() => listening);

    return server;
  });

describe("backpressure", () => {
  it("leaves a body nobody reads with the client instead of queueing it", () =>
    Effect.gen(function* () {
      const total = 512 * BLOCK.byteLength;
      const resume = yield* Deferred.make<void>();

      yield* Effect.gen(function* () {
        const server = yield* resume.pipe(slowReader, serving);

        // SAFETY: a server listening on a host and port reports an AddressInfo.
        const { port } = server.address() as AddressInfo;
        const url = `http://127.0.0.1:${port}`;

        let received = () => total;

        server.once("request", (incoming) => {
          received = () => incoming.socket.bytesRead;
        });

        const arrived = once(server, "request");

        const answer = yield* HttpClientRequest.post(url).pipe(
          HttpClientRequest.bodyStream(blocks(512)),
          HttpClient.execute,
          Effect.flatMap((response) => response.text),
          Effect.forkChild,
        );

        yield* Effect.promise(() => arrived);

        // Many round trips on another connection: time to receive it all, if it were being read.
        yield* Effect.forEach(
          Arr.range(1, 200),
          () => Effect.flatMap(HttpClient.get(url), (pong) => pong.text),
          { concurrency: 1 },
        );

        const taken = received();

        assert.ok(taken < total / 8, `the server took in ${taken} of ${total} bytes`);

        yield* Deferred.succeed(resume, undefined);

        const size = yield* Fiber.join(answer);

        assert.equal(size, `${total}`, "a late reader still gets every byte");
      }).pipe(Effect.scoped);
    }).pipe(Effect.provide(NodeHttpClient.layerNodeHttp), Effect.runPromise));

  it("interrupts an in-flight handler when the client disconnects before headers are sent", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();

      const api = Layer.succeed(ManualApi, {
        handle: (request) => {
          const { pathname } = new URL(request.url);

          if (pathname === "/fast") return Effect.succeed(new Response("ok"));

          return Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          );
        },
      });

      const server = yield* serving(api);

      // SAFETY: a server listening on a host and port reports an AddressInfo.
      const { port } = server.address() as AddressInfo;

      const socket = yield* Effect.acquireRelease(
        Effect.sync(() => connect(port, "127.0.0.1")),
        (open) => Effect.sync(() => open.destroy()),
      );

      socket.write("GET /slow HTTP/1.1\r\nHost: manual\r\n\r\n");

      yield* Deferred.await(entered);
      socket.destroy();

      const caught = yield* Deferred.await(interrupted).pipe(
        Effect.as(true),
        Effect.timeoutOption("2 seconds"),
      );

      assert.equal(
        Option.isSome(caught),
        true,
        "expected client disconnect before response headers to interrupt api.handle",
      );

      const fast = yield* Effect.flatMap(
        HttpClient.get(`http://127.0.0.1:${port}/fast`),
        (response) => response.text,
      );

      assert.equal(fast, "ok");
    }).pipe(Effect.scoped, Effect.provide(NodeHttpClient.layerNodeHttp), Effect.runPromise));
});
