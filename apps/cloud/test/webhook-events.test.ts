import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NodeHttpServer } from "@effect/platform-node";
import {
  Context,
  type Duration,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  pipe,
  Predicate,
  Queue,
  Ref,
  Schema,
  Scope,
} from "effect";
import * as Arr from "effect/Array";
import { Base64 } from "effect/encoding";
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Str from "effect/String";
import { jsonText } from "manual/src/core/json.ts";
import { pngOfSize } from "manual/test/fixtures/memory.ts";
import { Webhook } from "standardwebhooks";

import {
  decoded,
  operator,
  pageNote,
  pair,
  pairingCode,
  provisioned,
  request,
  sendNote,
} from "./fixtures/clients.ts";
import { run, runningStack, stateDirectory } from "./fixtures/stack.ts";
import { workerdSpace } from "./fixtures/workerd.ts";

/**
 * Official MCP Events protocol on real workerd against a real local HTTP receiver:
 * - Unmodified production stack: disabled when MANUAL_EVENT_ORIGINS is empty; strict egress
 *   enforcement and schema advertisement when configured.
 * - Real workerd + real local HTTP receiver: challenge verification (success, wrong challenge,
 *   redirect, timeout), committed vs rolled-back writes, filters, retry with same eventId & fresh
 *   signature, 410 & 413, rotation, refresh without duplicates, expiry + replay + truncation,
 *   real workerd restart mid-delivery, idempotent unsubscribe, revoked credential, and two workspaces.
 */

const ALLOWED_ORIGIN = "https://hooks.receiver.example";

const secretOf = (fill: number) => `whsec_${Base64.encode(new Uint8Array(32).fill(fill))}`;

interface ReceivedRequest {
  readonly path: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

type ReceiverHandler = (
  req: ReceivedRequest,
) => Effect.Effect<HttpServerResponse.HttpServerResponse>;

const VerificationBody = Schema.Struct({
  type: Schema.Literal("verification"),
  challenge: Schema.String,
});

const decodeVerification = Schema.decodeOption(Schema.fromJsonString(VerificationBody));

const defaultReceiverResponse = (req: ReceivedRequest) =>
  Option.match(decodeVerification(req.body), {
    onSome: ({ challenge }) =>
      Effect.map(jsonText({ challenge }), (text) =>
        HttpServerResponse.text(text, { status: 200, contentType: "application/json" }),
      ),
    onNone: () =>
      Effect.succeed(
        HttpServerResponse.text('{"ok":true}', { status: 200, contentType: "application/json" }),
      ),
  });

/** Real local HTTP server on a random loopback port; closed cleanly with the Effect scope. */
const localReceiver = () =>
  Effect.gen(function* () {
    const received = yield* Queue.unbounded<ReceivedRequest>();
    const handlerRef = yield* Ref.make<Option.Option<ReceiverHandler>>(Option.none());
    const serverContext = yield* Layer.build(NodeHttpServer.layerTest);
    const server = Context.get(serverContext, HttpServer.HttpServer);

    const app = Effect.interruptible(
      Effect.gen(function* () {
        const req = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* Effect.orElseSucceed(req.text, () => "");

        const entry: ReceivedRequest = {
          path: req.url,
          body,
          headers: req.headers,
        };

        yield* Queue.offer(received, entry);
        const custom = yield* Ref.get(handlerRef);

        return yield* Option.match(custom, {
          onNone: () => defaultReceiverResponse(entry),
          onSome: (runHandler) => runHandler(entry),
        }).pipe(Effect.orDie);
      }),
    );

    yield* server.serve(app);

    const port = Match.value(server.address).pipe(
      Match.tag("InetAddressV4", (addr) => addr.port),
      Match.tag("InetAddressV6", (addr) => addr.port),
      Match.orElse(() => 0),
    );

    const url = `http://127.0.0.1:${port}`;

    const setHandler = (handler: Option.Option<ReceiverHandler>) => Ref.set(handlerRef, handler);

    const next = (timeout: Duration.Input = "15 seconds") =>
      Queue.take(received).pipe(Effect.timeoutOption(timeout));

    const takeNext = (timeout: Duration.Input = "15 seconds") =>
      Effect.map(next(timeout), Option.getOrThrow);

    const expectQuiet = (timeout: Duration.Input) =>
      Effect.map(next(timeout), (item) => {
        assert.ok(Option.isNone(item));
      });

    return { url, received, setHandler, next, takeNext, expectQuiet };
  });

const RpcEnvelope = Schema.Struct({
  result: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(
    Schema.Struct({
      code: Schema.Finite,
      message: Schema.String,
      data: Schema.optionalKey(Schema.Json),
    }),
  ),
});

const InitResult = Schema.Struct({
  capabilities: Schema.Record(Schema.String, Schema.Json),
});

const EventsListResult = Schema.Struct({
  events: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      inputSchema: Schema.Struct({ additionalProperties: Schema.Boolean }),
      payloadSchema: Schema.Struct({ additionalProperties: Schema.Boolean }),
    }),
  ),
});

const ReasonData = Schema.Struct({ reason: Schema.String });

const SubscribeResult = Schema.Struct({
  id: Schema.String,
  refreshBefore: Schema.String,
  cursor: Schema.String,
  truncated: Schema.Boolean,
});

const EventBody = Schema.Struct({
  eventId: Schema.String,
  name: Schema.String,
  timestamp: Schema.String,
  data: Schema.Record(Schema.String, Schema.Json),
  cursor: Schema.String,
});

const PublishToolResult = Schema.Struct({
  content: Schema.NonEmptyArray(Schema.Struct({ text: Schema.String })),
});

const PublishDocumentId = Schema.Struct({ documentId: Schema.String });

const Credentials = Schema.Struct({
  credentials: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })),
});

const decodeSubscribe = Schema.decodeUnknownEffect(SubscribeResult);

const decodeEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(EventBody));

const decodeReason = Schema.decodeUnknownEffect(ReasonData);

const mcpRpc = (url: string, token: string, method: string, params?: Schema.Json) =>
  Effect.gen(function* () {
    const fetch = yield* FetchHttpClient.Fetch;

    const body = yield* jsonText(
      params === undefined
        ? { jsonrpc: "2.0", id: 1, method }
        : { jsonrpc: "2.0", id: 1, method, params },
    );

    const response = yield* Effect.promise(() =>
      fetch(`${url}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body,
      }),
    );

    assert.equal(response.status, 200);
    const json = yield* Effect.promise(() => response.json());

    return yield* Schema.decodeUnknownEffect(RpcEnvelope)(json);
  });

const verifyWebhook = (secret: string, req: ReceivedRequest) =>
  new Webhook(secret).verify(req.body, {
    "webhook-id": req.headers["webhook-id"] ?? "",
    "webhook-timestamp": req.headers["webhook-timestamp"] ?? "",
    "webhook-signature": req.headers["webhook-signature"] ?? "",
  });

const WorkerdSecrets = Schema.Struct({ code: Schema.String, token: Schema.String });

const PairedDevice = Schema.Struct({ token: Schema.String });

describe("Official MCP Events on real workerd", () => {
  it("verifies a callback and delivers a signed event through workerd's own fetch", () =>
    run(
      Effect.gen(function* () {
        const receiver = yield* localReceiver();
        const url = yield* workerdSpace(ALLOWED_ORIGIN, receiver.url);
        const provisioning = yield* request(`${url}/provision`, { method: "POST" });
        const { code, token } = yield* decoded(provisioning, WorkerdSecrets);
        const device = yield* Effect.flatMap(pair(url, code), (res) => decoded(res, PairedDevice));
        const secret = secretOf(0x31);

        const subscribed = yield* mcpRpc(url, token, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/default-fetch`, secret },
        });

        assert.deepEqual(subscribed.error, undefined);

        const challenge = yield* receiver.takeNext();

        assert.equal(challenge.path, "/default-fetch");
        assert.equal(challenge.headers.host, "hooks.receiver.example");
        assert.ok(pipe(challenge.body, decodeVerification, Option.isSome));
        verifyWebhook(secret, challenge);

        const sent = yield* sendNote(url, device.token, {
          meta: pageNote("workerd-note-1"),
          image: pngOfSize(64),
        });

        assert.equal(sent.status, 202);

        const delivery = yield* receiver.takeNext();
        const event = yield* decodeEvent(delivery.body);

        verifyWebhook(secret, delivery);
        assert.equal(event.name, "annotation.created");
        assert.equal(delivery.headers["webhook-id"], event.eventId);
      }),
    ));

  it("stays off when MANUAL_EVENT_ORIGINS is empty and enforces strict egress on the production stack", () =>
    run(
      Effect.gen(function* () {
        // 1. Default production stack with MANUAL_EVENT_ORIGINS unset: off everywhere.
        const offDir = yield* stateDirectory;
        const offUrl = yield* runningStack(offDir);
        const offSpace = yield* provisioned(offUrl, "OffSpace");

        const offInit = yield* mcpRpc(offUrl, offSpace.agent, "initialize", {
          protocolVersion: "2025-06-18",
        });

        const offParsed = yield* Schema.decodeUnknownEffect(InitResult)(offInit.result);

        assert.equal(offParsed.capabilities.events, undefined);

        yield* Effect.forEach(
          ["events/list", "events/subscribe", "events/unsubscribe"],
          (method) =>
            Effect.map(mcpRpc(offUrl, offSpace.agent, method, {}), (res) => {
              assert.equal(res.error?.code, -32601, method);
            }),
          { concurrency: 1 },
        );

        // 2. Production stack with MANUAL_EVENT_ORIGINS set: advertises events & rejects bad URLs.
        const onDir = yield* stateDirectory;

        const onUrl = yield* runningStack(onDir, {
          env: { MANUAL_EVENT_ORIGINS: ALLOWED_ORIGIN },
        });

        const onSpace = yield* provisioned(onUrl, "OnSpace");

        const onInit = yield* mcpRpc(onUrl, onSpace.agent, "initialize", {
          protocolVersion: "2025-06-18",
        });

        const onParsed = yield* Schema.decodeUnknownEffect(InitResult)(onInit.result);

        assert.deepEqual(onParsed.capabilities.events, {});

        // server/discover (MCP 2.0) is intentionally omitted.
        const discover = yield* mcpRpc(onUrl, onSpace.agent, "server/discover", {});

        assert.equal(discover.error?.code, -32601);

        const listed = yield* mcpRpc(onUrl, onSpace.agent, "events/list", {});
        const catalog = yield* Schema.decodeUnknownEffect(EventsListResult)(listed.result);

        assert.deepEqual(
          Arr.map(catalog.events, (e) => e.name),
          ["device.paired", "annotation.created", "document.updated"],
        );

        Arr.forEach(catalog.events, (def) => {
          assert.equal(def.inputSchema.additionalProperties, false);
          assert.equal(def.payloadSchema.additionalProperties, false);
        });

        const secret = secretOf(0x11);

        const rejectedUrls: ReadonlyArray<readonly [string, string]> = [
          ["https://evil.example/cb", "origin_not_allowed"],
          ["https://hooks.receiver.example.evil.com/cb", "origin_not_allowed"],
          ["https://sub.hooks.receiver.example/cb", "origin_not_allowed"],
          ["https://127.0.0.1/cb", "ip_literal_not_allowed"],
          ["https://[::1]/cb", "ip_literal_not_allowed"],
          ["https://localhost/cb", "local_host_not_allowed"],
          ["https://metadata.google.internal/cb", "local_host_not_allowed"],
          ["https://hooks.receiver.example:8443/cb", "port_not_allowed"],
          ["https://user:pass@hooks.receiver.example/cb", "userinfo_not_allowed"],
          ["https://hooks.receiver.example/cb#frag", "fragment_not_allowed"],
          ["http://hooks.receiver.example/cb", "insecure_scheme"],
        ];

        yield* Effect.forEach(
          rejectedUrls,
          ([badUrl, expectedReason]) =>
            Effect.gen(function* () {
              const res = yield* mcpRpc(onUrl, onSpace.agent, "events/subscribe", {
                name: "annotation.created",
                delivery: { mode: "webhook", url: badUrl, secret },
              });

              assert.equal(res.error?.code, -32015, badUrl);
              const reason = yield* decodeReason(res.error?.data);

              assert.equal(reason.reason, expectedReason, badUrl);
            }),
          { concurrency: 1 },
        );
      }),
    ));

  it("delivers signed events end-to-end on workerd: challenges, filters, retries, 410, 413, rotation, refresh, unsubscribe, revocation and workspace isolation", () =>
    run(
      Effect.gen(function* () {
        const receiver = yield* localReceiver();
        const dir = yield* stateDirectory;

        const url = yield* runningStack(dir, {
          config: "test/fixtures/events.stack.ts",
          env: {
            MANUAL_EVENT_ORIGINS: ALLOWED_ORIGIN,
            TEST_RECEIVER_URL: receiver.url,
          },
        });

        const leo = yield* provisioned(url, "Leo");
        const mia = yield* provisioned(url, "Mia");
        const secret1 = secretOf(0x21);
        const secret2 = secretOf(0x22);

        // --- Challenge failures: wrong challenge, redirect, timeout ---
        yield* receiver.setHandler(
          Option.some(() =>
            Effect.succeed(
              HttpServerResponse.text('{"challenge":"wrong-value"}', {
                status: 200,
                contentType: "application/json",
              }),
            ),
          ),
        );

        const wrongChallenge = yield* mcpRpc(url, leo.agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/wrong`, secret: secret1 },
        });

        assert.equal(wrongChallenge.error?.code, -32015);
        assert.equal((yield* decodeReason(wrongChallenge.error?.data)).reason, "challenge_failed");
        yield* receiver.next();

        yield* receiver.setHandler(
          Option.some(() =>
            Effect.succeed(
              HttpServerResponse.empty({
                status: 302,
                headers: { location: `${ALLOWED_ORIGIN}/elsewhere` },
              }),
            ),
          ),
        );

        const redirected = yield* mcpRpc(url, leo.agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/redir`, secret: secret1 },
        });

        assert.equal(redirected.error?.code, -32015);
        assert.equal((yield* decodeReason(redirected.error?.data)).reason, "redirect_not_allowed");
        yield* receiver.next();

        yield* receiver.setHandler(Option.some(() => Effect.never));

        const timedOut = yield* mcpRpc(url, leo.agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/hang`, secret: secret1 },
        });

        assert.equal(timedOut.error?.code, -32015);
        assert.equal((yield* decodeReason(timedOut.error?.data)).reason, "timeout");
        yield* receiver.next();

        // --- Challenge success + deterministic id + device.paired, annotation.created, document.updated ---
        yield* receiver.setHandler(Option.none());

        const subAnnRes = yield* mcpRpc(url, leo.agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/leo`, secret: secret1 },
        });

        const subAnn = yield* decodeSubscribe(subAnnRes.result);
        const challengeReq = yield* receiver.takeNext();

        verifyWebhook(secret1, challengeReq);
        assert.equal(challengeReq.headers["x-mcp-subscription-id"], subAnn.id);

        // Subscribe to device.paired & document.updated on same callback URL (uses verification cache!).
        const subPairRes = yield* mcpRpc(url, leo.agent, "events/subscribe", {
          name: "device.paired",
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/leo`, secret: secret1 },
        });

        const subDocRes = yield* mcpRpc(url, leo.agent, "events/subscribe", {
          name: "document.updated",
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/leo`, secret: secret1 },
        });

        assert.equal(subPairRes.error, undefined);
        assert.equal(subDocRes.error, undefined);

        // Mia subscribes in her own workspace on /mia: must never hear Leo's events.
        const subMiaRes = yield* mcpRpc(url, mia.agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/mia`, secret: secret1 },
        });

        assert.equal(subMiaRes.error, undefined);
        yield* receiver.next(); // Mia's challenge

        // Pair a second device in Leo's workspace -> device.paired delivered!
        const code2 = yield* pairingCode(url, leo.space);
        const paired2 = yield* pair(url, code2);

        assert.equal(paired2.status, 201);

        const pairEventReq = yield* receiver.takeNext();

        verifyWebhook(secret1, pairEventReq);
        const pairEvent = yield* decodeEvent(pairEventReq.body);

        assert.equal(pairEvent.name, "device.paired");
        assert.equal(pairEvent.data.pairedDeviceCount, 2);

        // Refused note upload (unknown project) -> NO event!
        const refused = yield* sendNote(url, leo.device, {
          meta: { ...pageNote("refused-0001"), target: { pageKey: "pk_ref", projectKey: "nope" } },
          image: pngOfSize(64),
        });

        assert.equal(refused.status, 403);

        // Committed note upload in Leo -> annotation.created delivered to /leo ONLY (not /mia)!
        const sent = yield* sendNote(url, leo.device, {
          meta: pageNote("workerd-0001"),
          image: pngOfSize(64),
        });

        assert.equal(sent.status, 202);
        const annEventReq = yield* receiver.takeNext();

        assert.equal(annEventReq.path, "/leo");
        verifyWebhook(secret1, annEventReq);
        const annEvent = yield* decodeEvent(annEventReq.body);

        assert.equal(annEvent.name, "annotation.created");
        assert.equal(annEvent.data.pendingAnnotations, 1);

        // Confirm Mia heard nothing.
        yield* receiver.expectQuiet("300 millis");

        // Publish a document in Leo -> document.updated with updatedByCredentialId!
        const sessionId = String(annEvent.data.sessionId);

        const pubRes = yield* mcpRpc(url, leo.agent, "tools/call", {
          name: "manual_publish",
          arguments: {
            sessionId,
            title: "Confidential Title",
            sections: [{ id: "s1", title: "One", body: "Confidential Body" }],
          },
        });

        assert.equal(pubRes.error, undefined);
        const docEventReq = yield* receiver.takeNext();

        verifyWebhook(secret1, docEventReq);
        assert.ok(!Str.includes("Confidential")(docEventReq.body));
        const docEvent = yield* decodeEvent(docEventReq.body);

        assert.equal(docEvent.name, "document.updated");
        assert.equal(docEvent.data.revision, 1);
        const actor = docEvent.data.updatedByCredentialId;

        assert.ok(Predicate.isString(actor) && Str.startsWith("agt_")(actor));

        const docId = String(docEvent.data.documentId);

        // --- Filters + canonical JSON argument refresh + secret rotation ---
        const filtered1Res = yield* mcpRpc(url, leo.agent, "events/subscribe", {
          name: "annotation.created",
          arguments: { documentId: docId, sessionId },
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/filtered`, secret: secret1 },
        });

        const filtered1 = yield* decodeSubscribe(filtered1Res.result);

        yield* receiver.next(); // challenge for /filtered

        // Refresh with reversed argument key order and new secret -> SAME id & dual-signature rotation!
        const filtered2Res = yield* mcpRpc(url, leo.agent, "events/subscribe", {
          name: "annotation.created",
          arguments: { sessionId, documentId: docId },
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/filtered`, secret: secret2 },
          cursor: filtered1.cursor,
        });

        const filtered2 = yield* decodeSubscribe(filtered2Res.result);

        assert.equal(filtered2.id, filtered1.id);

        // Unsubscribe unfiltered /leo annotation subscription (twice -> idempotent!).
        const unsub1 = yield* mcpRpc(url, leo.agent, "events/unsubscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/leo` },
        });

        const unsub2 = yield* mcpRpc(url, leo.agent, "events/unsubscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/leo` },
        });

        assert.deepEqual(unsub1.result, {});
        assert.deepEqual(unsub2.result, {});

        // Send a note on a different page (no documentId): /filtered must NOT receive it.
        yield* sendNote(url, leo.device, {
          meta: pageNote("other-0001"),
          image: pngOfSize(64),
        });
        yield* receiver.expectQuiet("400 millis");

        // Send a note targeting docId: /filtered receives it signed with BOTH secret2 and secret1!
        yield* sendNote(url, leo.device, {
          meta: {
            clientId: "docnote-0001",
            kind: "lasso",
            target: { pageKey: "pk_doc", documentId: docId, revision: 1, sectionId: "s1" },
            page: { fileKind: "DOC", page: 0, width: 1404, height: 1872 },
          },
          image: pngOfSize(64),
        });

        const rotatedReq = yield* receiver.takeNext();

        assert.equal(rotatedReq.path, "/filtered");
        verifyWebhook(secret2, rotatedReq);
        verifyWebhook(secret1, rotatedReq);

        // --- Retry with same eventId & fresh signature ---
        const retryHits = yield* Ref.make(0);

        yield* receiver.setHandler(
          Option.some(() =>
            Ref.updateAndGet(retryHits, (n) => n + 1).pipe(
              Effect.map((hit) =>
                hit === 1
                  ? HttpServerResponse.text("try again", { status: 503 })
                  : HttpServerResponse.text("ok", { status: 200 }),
              ),
            ),
          ),
        );

        yield* sendNote(url, leo.device, {
          meta: {
            clientId: "retry-0001",
            kind: "lasso",
            target: { pageKey: "pk_doc", documentId: docId, revision: 1, sectionId: "s1" },
            page: { fileKind: "DOC", page: 0, width: 1404, height: 1872 },
          },
          image: pngOfSize(64),
        });

        const attempt1 = yield* receiver.takeNext();
        const attempt2 = yield* receiver.takeNext();
        const ev1 = yield* decodeEvent(attempt1.body);
        const ev2 = yield* decodeEvent(attempt2.body);

        assert.equal(attempt2.headers["webhook-id"], attempt1.headers["webhook-id"]);
        assert.equal(ev2.eventId, ev1.eventId);
        assert.ok(
          Number(attempt2.headers["webhook-timestamp"]) >=
            Number(attempt1.headers["webhook-timestamp"]),
        );
        verifyWebhook(secret2, attempt2);

        // --- 413 (no retry, subscription stays alive) and 410 (no retry, subscription stopped) ---
        yield* receiver.setHandler(
          Option.some(() => Effect.succeed(HttpServerResponse.text("too big", { status: 413 }))),
        );

        yield* sendNote(url, leo.device, {
          meta: {
            clientId: "status413-01",
            kind: "lasso",
            target: { pageKey: "pk_doc", documentId: docId, revision: 1, sectionId: "s1" },
            page: { fileKind: "DOC", page: 0, width: 1404, height: 1872 },
          },
          image: pngOfSize(64),
        });

        const got413 = yield* receiver.takeNext();

        assert.equal(got413.path, "/filtered");
        // Must NOT retry 413 (wait longer than 1s base backoff).
        yield* receiver.expectQuiet("1500 millis");

        // Next event still delivers because 413 kept the subscription active -> now answer 410!
        yield* receiver.setHandler(
          Option.some(() => Effect.succeed(HttpServerResponse.text("gone", { status: 410 }))),
        );

        yield* sendNote(url, leo.device, {
          meta: {
            clientId: "status410-01",
            kind: "lasso",
            target: { pageKey: "pk_doc", documentId: docId, revision: 1, sectionId: "s1" },
            page: { fileKind: "DOC", page: 0, width: 1404, height: 1872 },
          },
          image: pngOfSize(64),
        });

        const got410 = yield* receiver.takeNext();

        assert.equal(got410.path, "/filtered");
        // Must NOT retry 410.
        yield* receiver.expectQuiet("1500 millis");

        // Subscription was deactivated by 410, so subsequent matching event is NOT delivered.
        yield* receiver.setHandler(Option.none());

        yield* sendNote(url, leo.device, {
          meta: {
            clientId: "after410-01",
            kind: "lasso",
            target: { pageKey: "pk_doc", documentId: docId, revision: 1, sectionId: "s1" },
            page: { fileKind: "DOC", page: 0, width: 1404, height: 1872 },
          },
          image: pngOfSize(64),
        });
        yield* receiver.expectQuiet("500 millis");

        // --- Revoked credential stops delivery ---
        yield* mcpRpc(url, leo.agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/leo`, secret: secret2 },
        });

        const credPath = `/spaces/${leo.space}/credentials`;

        const { credentials } = yield* Effect.flatMap(operator(url, "GET", credPath), (ans) =>
          decoded(ans, Credentials),
        );

        const leoAgent = Option.getOrThrow(Arr.findFirst(credentials, (c) => c.kind === "agent"));

        yield* operator(url, "DELETE", `${credPath}/${leoAgent.id}`);

        yield* sendNote(url, leo.device, {
          meta: pageNote("revoked-0001"),
          image: pngOfSize(64),
        });
        yield* receiver.expectQuiet("500 millis");
      }),
    ));

  it("handles expiry, replay, truncation and a real workerd restart in the middle of a delivery", () =>
    run(
      Effect.gen(function* () {
        const receiver = yield* localReceiver();
        const dir = yield* stateDirectory;
        const secret = secretOf(0x61);

        const stackEnv = {
          MANUAL_EVENT_ORIGINS: ALLOWED_ORIGIN,
          TEST_RECEIVER_URL: receiver.url,
        };

        // --- Part 1: start workerd #1, test expiry + replay, then interrupt mid-delivery ---
        const scope1 = yield* Effect.acquireRelease(Scope.make(), (s) => Scope.close(s, Exit.void));

        const url1 = yield* runningStack(dir, {
          config: "test/fixtures/events.stack.ts",
          env: stackEnv,
        }).pipe(Scope.provide(scope1));

        const leo = yield* provisioned(url1, "Leo");

        // Subscribe with short 1.2s TTL.
        const shortSubRes = yield* mcpRpc(url1, leo.agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/replay`, secret },
          ttlMs: 1200,
        });

        const shortSub = yield* decodeSubscribe(shortSubRes.result);

        yield* receiver.next(); // verification challenge

        // Wait past the 1.2s TTL (no events expected).
        yield* receiver.expectQuiet("1800 millis");

        // Send a note while expired -> must NOT deliver.
        yield* sendNote(url1, leo.device, {
          meta: pageNote("expired-0001"),
          image: pngOfSize(64),
        });
        yield* receiver.expectQuiet("500 millis");

        // Re-subscribe with saved cursor -> replays the missed note with truncated: false!
        const replayedRes = yield* mcpRpc(url1, leo.agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/replay`, secret },
          cursor: shortSub.cursor,
          ttlMs: 60_000,
        });

        const replayed = yield* decodeSubscribe(replayedRes.result);

        assert.equal(replayed.id, shortSub.id);
        assert.equal(replayed.truncated, false);
        const replayedReq = yield* receiver.takeNext();

        verifyWebhook(secret, replayedReq);
        assert.equal((yield* decodeEvent(replayedReq.body)).name, "annotation.created");

        // --- Real workerd restart mid-delivery ---
        // Hold the next delivery connection open without answering while killing workerd #1!
        yield* receiver.setHandler(Option.some(() => Effect.never));

        yield* sendNote(url1, leo.device, {
          meta: pageNote("restart-0001"),
          image: pngOfSize(64),
        });

        const firstAttempt = yield* receiver.takeNext("10 seconds");
        const interruptedEventId = (yield* decodeEvent(firstAttempt.body)).eventId;

        assert.equal(firstAttempt.headers["webhook-id"], interruptedEventId);

        // Stop workerd #1 mid-delivery!
        yield* Scope.close(scope1, Exit.void);

        // Receiver now accepts deliveries with 200 OK.
        yield* receiver.setHandler(Option.none());

        // Start workerd #2 on the EXACT SAME stateDirectory (same Durable Object SQLite)!
        const url2 = yield* runningStack(dir, {
          config: "test/fixtures/events.stack.ts",
          env: stackEnv,
        });

        // Touch the space so workerd loads the Durable Object and runs its startup self-heal + alarm.
        const ping = yield* mcpRpc(url2, leo.agent, "ping", {});

        assert.deepEqual(ping.result, {});

        const resumedAttempt = yield* receiver.takeNext("15 seconds");

        assert.equal(resumedAttempt.headers["webhook-id"], interruptedEventId);
        assert.equal((yield* decodeEvent(resumedAttempt.body)).eventId, interruptedEventId);
        verifyWebhook(secret, resumedAttempt);

        // --- Truncation on real workerd after exceeding 250 retained events ---
        const pubRes = yield* mcpRpc(url2, leo.agent, "tools/call", {
          name: "manual_publish",
          arguments: {
            projectKey: "locus",
            title: "Counter",
            sections: [{ id: "s1", title: "One", body: "v1" }],
          },
        });

        const pubTool = yield* Schema.decodeUnknownEffect(PublishToolResult)(pubRes.result);

        const { documentId: docId } = yield* Schema.decodeEffect(
          Schema.fromJsonString(PublishDocumentId),
        )(pubTool.content[0].text);

        yield* Effect.forEach(
          Arr.makeBy(252, (index) => index + 1),
          (rev) =>
            Effect.map(
              mcpRpc(url2, leo.agent, "tools/call", {
                name: "manual_update",
                arguments: {
                  documentId: docId,
                  baseRevision: rev,
                  sections: [{ id: "s1", title: "One", body: `v${rev + 1}` }],
                },
              }),
              (upd) => {
                assert.equal(upd.error, undefined);
              },
            ),
          { concurrency: 1 },
        );

        const truncRes = yield* mcpRpc(url2, leo.agent, "events/subscribe", {
          name: "document.updated",
          delivery: { mode: "webhook", url: `${ALLOWED_ORIGIN}/replay`, secret },
          cursor: shortSub.cursor,
        });

        const trunc = yield* decodeSubscribe(truncRes.result);

        assert.equal(trunc.truncated, true);
      }),
    ));
});
