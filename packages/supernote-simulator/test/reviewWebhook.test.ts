// Step 7 of the whole-plan review: a submitted review delivered as one signed `annotation.created`
// webhook through real workerd's unmodified default `fetch`.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Context, Effect, Layer, Match, Option, pipe, Queue, Schema } from "effect";
import * as Arr from "effect/Array";
import { Base64 } from "effect/encoding";
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Str from "effect/String";

import { decoded, pair, request } from "../../../apps/cloud/test/fixtures/clients.ts";
import { workerdSpace } from "../../../apps/cloud/test/fixtures/workerd.ts";
import { jsonText } from "../../../src/core/json.ts";
import { utf8Bytes } from "../../../src/files/bytes.ts";
import {
  announcement,
  FileAnswer,
  overHttp,
  parsed,
  ReviewAnswer,
  reviewRoutes,
  SubmitAnswer,
} from "../../../test/fixtures/reviews.ts";
import { createBlankRgba, encodePng } from "../src/png.ts";

const ALLOWED_ORIGIN = "https://hooks.receiver.example";

const SECRET_BYTES = new Uint8Array(32).fill(0x52);

const SECRET = `whsec_${Base64.encode(SECRET_BYTES)}`;

const MARKED_PAGES = [0, 2] as const;

interface ReceivedRequest {
  readonly path: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

const VerificationBody = Schema.Struct({
  type: Schema.Literal("verification"),
  challenge: Schema.String,
});

const decodeVerification = Schema.decodeOption(Schema.fromJsonString(VerificationBody));

const WorkerdSecrets = Schema.Struct({ code: Schema.String, token: Schema.String });

const PairedDevice = Schema.Struct({ token: Schema.String });

const RpcEnvelope = Schema.Struct({
  result: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(
    Schema.Struct({
      code: Schema.Finite,
      message: Schema.String,
    }),
  ),
});

const ToolText = Schema.Struct({
  content: Schema.Tuple([Schema.Struct({ text: Schema.String })]),
});

const Published = Schema.Struct({ documentId: Schema.String, revision: Schema.Finite });

const EventEnvelope = Schema.Struct({
  eventId: Schema.String,
  name: Schema.String,
  timestamp: Schema.String,
  data: Schema.Record(Schema.String, Schema.Json),
  cursor: Schema.String,
});

const decodeEvent = Schema.decodeEffect(Schema.fromJsonString(EventEnvelope));

const verifySignature = (req: ReceivedRequest) =>
  Effect.gen(function* () {
    const id = req.headers["webhook-id"] ?? "";
    const timestamp = req.headers["webhook-timestamp"] ?? "";
    const signature = req.headers["webhook-signature"] ?? "";

    const key = yield* Effect.promise(() =>
      crypto.subtle.importKey("raw", SECRET_BYTES, { name: "HMAC", hash: "SHA-256" }, false, [
        "sign",
      ]),
    );

    const mac = yield* Effect.promise(() =>
      crypto.subtle.sign("HMAC", key, utf8Bytes(`${id}.${timestamp}.${req.body}`)),
    );

    const expected = Base64.encode(new Uint8Array(mac));

    assert.ok(id.length > 0, "missing webhook-id header");
    assert.ok(timestamp.length > 0, "missing webhook-timestamp header");
    assert.ok(
      Arr.contains(Str.split(" ")(signature), `v1,${expected}`),
      `unexpected signature: ${signature}`,
    );
  });

/** Real local HTTP server on a random loopback port; closed cleanly with the Effect scope. */
const localReceiver = Effect.gen(function* () {
  const received = yield* Queue.unbounded<ReceivedRequest>();
  const serverContext = yield* Layer.build(NodeHttpServer.layerTest);
  const server = Context.get(serverContext, HttpServer.HttpServer);

  const app = Effect.interruptible(
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest;
      const body = yield* Effect.orElseSucceed(req.text, () => "");
      const entry: ReceivedRequest = { path: req.url, body, headers: req.headers };

      yield* Queue.offer(received, entry);

      return yield* Option.match(decodeVerification(body), {
        onSome: ({ challenge }) =>
          Effect.map(jsonText({ challenge }), (text) =>
            HttpServerResponse.text(text, { status: 200, contentType: "application/json" }),
          ),
        onNone: () =>
          Effect.succeed(
            HttpServerResponse.text('{"ok":true}', {
              status: 200,
              contentType: "application/json",
            }),
          ),
      }).pipe(Effect.orDie);
    }),
  );

  yield* server.serve(app);

  const port = Match.value(server.address).pipe(
    Match.tag("InetAddressV4", (addr) => addr.port),
    Match.tag("InetAddressV6", (addr) => addr.port),
    Match.orElse(() => 0),
  );

  const next = (timeout: "15 seconds" | "1 second" = "15 seconds") =>
    Queue.take(received).pipe(Effect.timeoutOption(timeout));

  const takeNext = Effect.map(next("15 seconds"), Option.getOrThrow);

  const expectQuiet = Effect.map(next("1 second"), (item) => {
    assert.ok(Option.isNone(item), "expected no webhook delivery");
  });

  return { url: `http://127.0.0.1:${port}`, takeNext, expectQuiet };
});

const mcpRpc = (
  url: string,
  token: string,
  method: string,
  params: Readonly<Record<string, Schema.Json>>,
) =>
  Effect.gen(function* () {
    const fetch = yield* FetchHttpClient.Fetch;
    const body = yield* jsonText({ jsonrpc: "2.0", id: 1, method, params });

    const res = yield* Effect.promise(() =>
      fetch(`${url}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body,
      }),
    );

    assert.equal(res.status, 200, `${method} failed: ${res.status}`);
    const json = yield* Effect.promise(() => res.json());

    return yield* Schema.decodeUnknownEffect(RpcEnvelope)(json);
  });

const markedPagePng = () => encodePng(createBlankRgba(351, 468));

const platform = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

describe("review webhook", () => {
  it("delivers one signed annotation.created per review through workerd's default fetch", () =>
    Effect.gen(function* () {
      const receiver = yield* localReceiver;
      const url = yield* workerdSpace(ALLOWED_ORIGIN, receiver.url);
      const provisioning = yield* request(`${url}/provision`, { method: "POST" });
      const { code, token } = yield* decoded(provisioning, WorkerdSecrets);
      const device = yield* Effect.flatMap(pair(url, code), (res) => decoded(res, PairedDevice));

      const subscribed = yield* mcpRpc(url, token, "events/subscribe", {
        name: "annotation.created",
        delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/review-hook`, secret: SECRET },
      });

      assert.equal(subscribed.error, undefined);

      const challenge = yield* receiver.takeNext;

      assert.equal(challenge.path, "/review-hook");
      assert.equal(challenge.headers.host, "hooks.receiver.example");
      assert.ok(pipe(challenge.body, decodeVerification, Option.isSome));
      yield* verifySignature(challenge);

      const pubRes = yield* mcpRpc(url, token, "tools/call", {
        name: "manual_publish",
        arguments: {
          projectKey: "locus",
          title: "Webhook Review Plan",
          sections: [
            { id: "s1", title: "Scope", body: "First section." },
            { id: "s2", title: "Risks", body: "Second section." },
            { id: "s3", title: "Rollout", body: "Third section." },
          ],
        },
      });

      assert.equal(pubRes.error, undefined);

      const pubTool = yield* Schema.decodeUnknownEffect(ToolText)(pubRes.result);

      const { documentId } = yield* Schema.decodeEffect(Schema.fromJsonString(Published))(
        pubTool.content[0].text,
      );

      const tablet = reviewRoutes(overHttp(url, device.token));

      const { reviewFile: file } = yield* Effect.flatMap(
        tablet.file(documentId, "latest"),
        (answer) => parsed(answer, FileAnswer),
      );

      assert.equal(file.pageCount, 3);

      const { review } = yield* Effect.flatMap(
        tablet.begin(announcement(file, "workerd-rvw-1", MARKED_PAGES)),
        (answer) => parsed(answer, ReviewAnswer),
      );

      const pagePng = markedPagePng();

      yield* Effect.forEach(
        MARKED_PAGES,
        (page) =>
          Effect.map(
            tablet.upload(review.id, page, {
              clientId: `workerd-rvw-1-p${page}`,
              image: pagePng,
              ink: `{"strokes":[[[${page},1],[2,3]]]}`,
            }),
            (res) => {
              assert.equal(res.status, 202);
            },
          ),
        { concurrency: 1 },
      );

      // Uploading pages must not emit any webhook before submit.
      yield* receiver.expectQuiet;

      const submitted = yield* Effect.flatMap(tablet.submit(review.id), (answer) =>
        parsed(answer, SubmitAnswer),
      );

      assert.equal(submitted.replayed, false);
      assert.equal(submitted.review.state, "submitted");
      assert.equal(submitted.review.prompts.length, 2);

      // Exactly one signed annotation.created delivery arrives for the whole review.
      const delivery = yield* receiver.takeNext;
      const event = yield* decodeEvent(delivery.body);

      assert.equal(delivery.path, "/review-hook");
      assert.equal(delivery.headers.host, "hooks.receiver.example");
      yield* verifySignature(delivery);
      assert.equal(event.name, "annotation.created");
      assert.equal(delivery.headers["webhook-id"], event.eventId);

      // No second webhook is delivered for the second page of the review.
      yield* receiver.expectQuiet;
    }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise));
});
