import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Clock, Duration, Effect, Option, Predicate, Schema } from "effect";
import * as Arr from "effect/Array";
import { Base64 } from "effect/encoding";
import { FetchHttpClient } from "effect/http";
import * as Str from "effect/String";
import { Webhook } from "standardwebhooks";

import { R2Blobs } from "../src/cloudflare/r2Blobs.ts";
import { Database, first, type SqlNull } from "../src/core/sql.ts";
import type { AppError } from "../src/core/errors.ts";
import { EVENT_DEFINITIONS } from "../src/core/eventLog.ts";
import { jsonText } from "../src/core/json.ts";
import { Repository } from "../src/core/store.ts";
import type { WebhookFetch } from "../src/mcp/eventEgress.ts";
import { WebhookEvents } from "../src/mcp/events.ts";
import { pngOfSize } from "./fixtures/memory.ts";
import { syntheticPdf } from "./fixtures/pdfs.ts";
import {
  bearer,
  bodyOf,
  credentials,
  inWorker,
  ORIGIN,
  rpc,
  send,
  upload,
  workerHost,
} from "./fixtures/worker.ts";
import { startHarness } from "./helpers.ts";

const CALLBACK_ORIGIN = "https://hooks.receiver.example";

const CALLBACK_URL = `${CALLBACK_ORIGIN}/mcp-events/cb`;

const ALLOWED = new Set([CALLBACK_ORIGIN]);

const secretOf = (fill: number) => `whsec_${Base64.encode(new Uint8Array(32).fill(fill))}`;

interface CapturedWebhook {
  readonly url: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

const headerRecord = (raw: Option.Option<NonNullable<RequestInit["headers"]>>) => {
  const out: Record<string, string> = {};

  new Headers(Option.getOrUndefined(raw)).forEach((value, key) => {
    out[Str.toLowerCase(key)] = value;
  });

  return out;
};

const mcpCall = (token: string, method: string, params?: Schema.Json) =>
  Effect.gen(function* () {
    const body = yield* jsonText(
      params === undefined
        ? { jsonrpc: "2.0", id: 1, method }
        : { jsonrpc: "2.0", id: 1, method, params },
    );

    return yield* send("/mcp", {
      method: "POST",
      headers: { ...bearer(token), "content-type": "application/json", origin: ORIGIN },
      body,
    });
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

const SubscribeResult = Schema.Struct({
  id: Schema.String,
  refreshBefore: Schema.String,
  cursor: Schema.String,
  truncated: Schema.Boolean,
});

const EventPayload = Schema.Struct({
  eventId: Schema.String,
  name: Schema.String,
  timestamp: Schema.String,
  data: Schema.Record(Schema.String, Schema.Json),
  cursor: Schema.String,
});

const VerificationBody = Schema.Struct({
  type: Schema.Literal("verification"),
  challenge: Schema.String,
});

const decodeVerification = Schema.decodeOption(Schema.fromJsonString(VerificationBody));

const decodeEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(EventPayload));

const decodeSubscribe = Schema.decodeUnknownEffect(SubscribeResult);

const makeReceiver = (
  onRequest?: (captured: CapturedWebhook) => Effect.Effect<Response, AppError>,
) => {
  const captured: Array<CapturedWebhook> = [];

  const fetchImpl: WebhookFetch = (url, init) => {
    const headers = headerRecord(Option.fromUndefinedOr(init.headers));
    const body = Predicate.isString(init.body) ? init.body : "";
    const record: CapturedWebhook = { url, body, headers };

    captured.push(record);

    if (onRequest !== undefined) return Effect.runPromise(onRequest(record));

    const challenge = decodeVerification(body);

    if (Option.isSome(challenge)) {
      return Effect.runPromise(
        Effect.map(
          jsonText({ challenge: challenge.value.challenge }),
          (text) =>
            new Response(text, {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        ),
      );
    }

    return Effect.runPromise(Effect.succeed(new Response("ok", { status: 200 })));
  };

  return { captured, fetchImpl };
};

const verifyWithStandardWebhooks = (secret: string, item: CapturedWebhook) =>
  new Webhook(secret).verify(item.body, {
    "webhook-id": item.headers["webhook-id"] ?? "",
    "webhook-timestamp": item.headers["webhook-timestamp"] ?? "",
    "webhook-signature": item.headers["webhook-signature"] ?? "",
  });

describe("MCP Webhook Events (in-worker & local)", () => {
  it("never advertises capabilities.events on a local Manual and returns -32601", () =>
    Effect.gen(function* () {
      const fetch = yield* FetchHttpClient.Fetch;

      const harness = yield* Effect.acquireRelease(
        Effect.promise(() => startHarness()),
        (started) => Effect.promise(() => started.close()),
      );

      const post = (method: string, params?: Schema.Json) =>
        Effect.gen(function* () {
          const body = yield* jsonText(
            params === undefined
              ? { jsonrpc: "2.0", id: 1, method }
              : { jsonrpc: "2.0", id: 1, method, params },
          );

          const res = yield* Effect.promise(() =>
            fetch(`${harness.url}/mcp`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${harness.agentToken}`,
                "content-type": "application/json",
              },
              body,
            }),
          );

          return yield* bodyOf(res, RpcEnvelope);
        });

      const init = yield* post("initialize", { protocolVersion: "2025-06-18" });
      const parsed = yield* Schema.decodeUnknownEffect(InitResult)(init.result);

      assert.equal(parsed.capabilities.events, undefined);

      yield* Effect.forEach(
        ["events/list", "events/subscribe", "events/unsubscribe", "server/discover"],
        (method) =>
          Effect.map(post(method, {}), (res) => {
            assert.equal(res.error?.code, -32601, method);
          }),
        { concurrency: 1 },
      );
    }).pipe(Effect.scoped, Effect.runPromise));

  it("writes events only inside committed transactions and never after a rolled-back write", () => {
    const receiver = makeReceiver();

    const host = workerHost({
      allowedOrigins: ALLOWED,
      webhookFetch: Option.some(receiver.fetchImpl),
    });

    return inWorker(
      Effect.gen(function* () {
        const db = yield* Database;
        const store = yield* Repository;
        const events = yield* WebhookEvents;
        const { agent, device } = yield* credentials;
        const secret = secretOf(0x11);

        yield* Effect.forEach(
          ["device.paired", "annotation.created", "document.updated"] as const,
          (name) =>
            Effect.gen(function* () {
              const res = yield* mcpCall(agent, "events/subscribe", {
                name,
                delivery: { mode: "webhook", url: CALLBACK_URL, secret },
              });

              const envelope = yield* bodyOf(res, RpcEnvelope);

              assert.equal(envelope.error, undefined);
            }),
          { concurrency: 1 },
        );

        // Only 1 challenge should have been sent thanks to (principal, callbackUrl) verification cache.
        assert.equal(receiver.captured.length, 1);
        verifyWithStandardWebhooks(secret, Option.getOrThrow(Arr.head(receiver.captured)));

        const countEvents = () =>
          first(db.sql.exec<{ readonly n: number }>("SELECT count(*) AS n FROM events"))?.n ?? 0;

        const before = countEvents();

        // 1. Failed/rolled-back device upload (disallowed project) writes zero events.
        const badUpload = yield* upload(device, "rollback-0001", pngOfSize(64), {
          projectKey: "not-allowed",
        });

        assert.equal(badUpload.status, 403);
        assert.equal(countEvents(), before);

        // 2. Rolled-back nested SQLite transaction around a real store.createPrompt writes zero events.
        assert.throws(() =>
          db.transactionSync(() => {
            store.createPrompt({
              deviceId: "dev_fake",
              meta: {
                clientId: "tx-abort-0001",
                kind: "page",
                target: { pageKey: "pk_abort", projectKey: "locus" },
                page: { fileKind: "NOTE", page: 0 },
              },
              ink: Option.none(),
              image: {
                id: "blb_abort",
                mime: "image/png",
                sha256: Str.repeat(64)("0"),
                width: 64,
                height: 64,
                inline: new Uint8Array(0),
              },
              page: Option.none(),
            });
            throw new Error("simulated failure before commit");
          }),
        );
        assert.equal(countEvents(), before);

        // 3. Committed note upload writes exactly one annotation.created event; replay writes zero.
        const sent = yield* upload(device, "commit-0001", pngOfSize(64));

        assert.equal(sent.status, 202);
        assert.equal(countEvents(), before + 1);

        const replayed = yield* upload(device, "commit-0001", pngOfSize(64));

        assert.equal(replayed.status, 200);
        assert.equal(countEvents(), before + 1);

        // 4. Committed document publish & update include updatedByCredentialId; conflict writes none.
        const published = yield* rpc(agent, "manual_publish", {
          projectKey: "locus",
          title: "Secret Document Title",
          sections: [{ id: "s1", title: "One", body: "Secret Document Body" }],
        });

        const pubData = yield* bodyOf(
          published,
          Schema.Struct({
            result: Schema.Struct({
              structuredContent: Schema.Struct({ documentId: Schema.String }),
            }),
          }),
        );

        const docId = pubData.result.structuredContent.documentId;

        const updated = yield* rpc(agent, "manual_update", {
          documentId: docId,
          baseRevision: 1,
          sections: [{ id: "s1", title: "One", body: "Edited body" }],
        });

        assert.equal(updated.status, 200);

        // Deliver all queued events via alarm and verify payload contents & signatures.
        yield* events.onAlarm;

        const deliveries = Arr.drop(receiver.captured, 1);

        assert.equal(deliveries.length, 3);

        Arr.forEach(deliveries, (item) => {
          verifyWithStandardWebhooks(secret, item);
          assert.ok(!Str.includes("Secret Document Title")(item.body), "never leak document title");
          assert.ok(!Str.includes("Secret Document Body")(item.body), "never leak document text");
          assert.ok(!Str.includes(secret)(item.body), "never leak signing secret");
        });

        const payloads = yield* Effect.forEach(deliveries, (item) => decodeEvent(item.body), {
          concurrency: 1,
        });

        const annPayloads = Arr.filter(payloads, (p) => p.name === "annotation.created");
        const docPayloads = Arr.filter(payloads, (p) => p.name === "document.updated");

        assert.equal(annPayloads.length, 1);
        assert.equal(docPayloads.length, 2);
        const [ann0] = annPayloads;
        const [doc0, doc1] = docPayloads;

        assert.ok(ann0 !== undefined && doc0 !== undefined && doc1 !== undefined);
        assert.equal(ann0.data.pendingAnnotations, 1);
        assert.equal(doc0.data.revision, 1);
        const actor = doc0.data.updatedByCredentialId;

        assert.ok(Predicate.isString(actor) && Str.startsWith("agt_")(actor));
        assert.equal(doc1.data.revision, 2);
        assert.equal(doc1.data.updatedByCredentialId, actor);
      }),
      host,
    );
  });

  it("delivers a PDF sent through a link at once: document.updated with no sections", () => {
    const receiver = makeReceiver();
    const alarms: Array<number> = [];

    const host = {
      ...workerHost({ allowedOrigins: ALLOWED, webhookFetch: Option.some(receiver.fetchImpl) }),
      alarm: {
        getAlarm: () => Promise.resolve(Option.getOrNull(Arr.last(alarms))),
        setAlarm: (at: number) => {
          alarms.push(at);

          return Promise.resolve();
        },
      },
    };

    return inWorker(
      Effect.gen(function* () {
        const events = yield* WebhookEvents;
        const { agent } = yield* credentials;
        const secret = secretOf(0x51);

        const subscribed = yield* mcpCall(agent, "events/subscribe", {
          name: "document.updated",
          delivery: { mode: "webhook", url: CALLBACK_URL, secret },
        });

        assert.equal((yield* bodyOf(subscribed, RpcEnvelope)).error, undefined);

        const linked = yield* rpc(agent, "manual_upload_pdf", {
          title: "Wake guide",
          projectKey: "locus",
        });

        const { result } = yield* bodyOf(
          linked,
          Schema.Struct({
            result: Schema.Struct({
              structuredContent: Schema.Struct({ upload: Schema.Struct({ url: Schema.String }) }),
            }),
          }),
        );

        // Only the upload may set the alarm from here on: it must ask for delivery now.
        alarms.length = 0;

        const before = yield* Clock.currentTimeMillis;

        const sent = yield* send(new URL(result.structuredContent.upload.url).pathname, {
          method: "PUT",
          headers: { "content-type": "application/pdf" },
          body: new Uint8Array(syntheticPdf({ pages: 2, seed: 21 })),
        });

        const after = yield* Clock.currentTimeMillis;

        assert.equal(sent.status, 201);
        assert.ok(
          Arr.some(alarms, (at) => at >= before && at <= after),
          `an alarm set during the upload, not later: ${Arr.join(Arr.map(alarms, String), ", ")}`,
        );

        yield* events.onAlarm;

        const delivered = yield* Effect.forEach(
          Arr.filter(receiver.captured, (item) => Option.isNone(decodeVerification(item.body))),
          (item) => decodeEvent(item.body),
          { concurrency: 1 },
        );

        assert.deepEqual(
          Arr.map(delivered, (event) => [event.name, event.data["sectionCount"]]),
          [["document.updated", 0]],
        );

        const definition = Arr.findFirst(
          EVENT_DEFINITIONS,
          (entry) => entry.name === "document.updated",
        );

        assert.deepEqual(
          Option.map(definition, (entry) => entry.payloadSchema.properties.sectionCount),
          Option.some({ type: "integer", minimum: 0 }),
        );
      }),
      host,
    );
  });

  it("rotates secrets with dual signatures during the window, clears old secret after, and deletes secrets on unsubscribe, expiry and revocation", () => {
    const receiver = makeReceiver();

    const host = workerHost({
      allowedOrigins: ALLOWED,
      webhookFetch: Option.some(receiver.fetchImpl),
      rotationWindowMs: 500,
      minTtlMs: 200,
    });

    return inWorker(
      Effect.gen(function* () {
        const db = yield* Database;
        const store = yield* Repository;
        const events = yield* WebhookEvents;
        const { agent, device } = yield* credentials;
        const secret1 = secretOf(0x21);
        const secret2 = secretOf(0x22);

        const sub1Res = yield* mcpCall(agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: CALLBACK_URL, secret: secret1 },
          ttlMs: 5000,
        });

        const sub1Env = yield* bodyOf(sub1Res, RpcEnvelope);
        const sub1 = yield* decodeSubscribe(sub1Env.result);

        // Rotate secret via refresh.
        const sub2Res = yield* mcpCall(agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: CALLBACK_URL, secret: secret2 },
          ttlMs: 5000,
          cursor: sub1.cursor,
        });

        const sub2Env = yield* bodyOf(sub2Res, RpcEnvelope);
        const sub2 = yield* decodeSubscribe(sub2Env.result);

        assert.equal(sub2.id, sub1.id);

        // Event during rotation window: signed with BOTH new and old secrets.
        yield* upload(device, "rot-0001", pngOfSize(64));
        yield* events.onAlarm;

        const duringWindow = Arr.last(receiver.captured);

        assert.ok(Option.isSome(duringWindow));
        verifyWithStandardWebhooks(secret2, duringWindow.value);
        verifyWithStandardWebhooks(secret1, duringWindow.value);

        // Move previous_secret_until into the past to simulate end of rotation window.
        db.sql.exec(
          "UPDATE event_subscriptions SET previous_secret_until = 0 WHERE id = ?",
          sub1.id,
        );

        yield* upload(device, "rot-0002", pngOfSize(64));
        yield* events.onAlarm;

        const afterWindow = Arr.last(receiver.captured);

        assert.ok(Option.isSome(afterWindow));
        verifyWithStandardWebhooks(secret2, afterWindow.value);
        assert.throws(() => verifyWithStandardWebhooks(secret1, afterWindow.value));

        const cleared = first(
          db.sql.exec<{ readonly previous_secret: string | SqlNull }>(
            "SELECT previous_secret FROM event_subscriptions WHERE id = ?",
            sub1.id,
          ),
        );

        assert.equal(cleared?.previous_secret, null);

        // Expiry deletes the subscription and its secret.
        db.sql.exec("UPDATE event_subscriptions SET expires_at = 0 WHERE id = ?", sub1.id);
        yield* events.onAlarm;
        assert.equal(
          first(
            db.sql.exec<{ readonly n: number }>("SELECT count(*) AS n FROM event_subscriptions"),
          )?.n,
          0,
        );

        // Re-subscribe and unsubscribe twice (idempotent), verifying secret deletion.
        yield* mcpCall(agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: CALLBACK_URL, secret: secret2 },
        });
        assert.equal(
          first(
            db.sql.exec<{ readonly n: number }>("SELECT count(*) AS n FROM event_subscriptions"),
          )?.n,
          1,
        );

        const unsub1Res = yield* mcpCall(agent, "events/unsubscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: CALLBACK_URL },
        });

        const unsub1 = yield* bodyOf(unsub1Res, RpcEnvelope);

        const unsub2Res = yield* mcpCall(agent, "events/unsubscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: CALLBACK_URL },
        });

        const unsub2 = yield* bodyOf(unsub2Res, RpcEnvelope);

        assert.deepEqual(unsub1.result, {});
        assert.deepEqual(unsub2.result, {});
        assert.equal(
          first(
            db.sql.exec<{ readonly n: number }>("SELECT count(*) AS n FROM event_subscriptions"),
          )?.n,
          0,
        );

        // Re-subscribe then revoke credential: secret and subscription removed immediately.
        yield* mcpCall(agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: CALLBACK_URL, secret: secret2 },
        });

        const agentRow = Arr.findFirst(store.listCredentials(), (c) => c.kind === "agent");

        assert.ok(Option.isSome(agentRow));
        assert.equal(store.revokeCredential(agentRow.value.id), true);
        assert.equal(
          first(
            db.sql.exec<{ readonly n: number }>("SELECT count(*) AS n FROM event_subscriptions"),
          )?.n,
          0,
        );
      }),
      host,
    );
  });

  it("refreshes without duplicating queued deliveries, replays after expiry and reports truncated after retention", () => {
    const receiver = makeReceiver();

    const host = workerHost({
      allowedOrigins: ALLOWED,
      webhookFetch: Option.some(receiver.fetchImpl),
      retention: { maxRetainedEvents: 3, retentionMs: Duration.toMillis(Duration.days(7)) },
    });

    return inWorker(
      Effect.gen(function* () {
        const db = yield* Database;
        const events = yield* WebhookEvents;
        const { agent, device } = yield* credentials;
        const secret = secretOf(0x31);

        // Subscribe with ttlMs: null -> server grants finite refreshBefore.
        const initialRes = yield* mcpCall(agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: CALLBACK_URL, secret },
          ttlMs: null,
        });

        const initialEnv = yield* bodyOf(initialRes, RpcEnvelope);
        const initial = yield* decodeSubscribe(initialEnv.result);

        assert.ok(initial.refreshBefore.length > 0);
        assert.equal(initial.truncated, false);

        // Send a note but DO NOT run alarm yet (delivery is still pending).
        yield* upload(device, "ref-0001", pngOfSize(64));

        // Refresh with the last cursor before alarm delivers: must NOT duplicate pending delivery
        // and must NOT advance returned cursor past the pending event.
        const refreshedRes = yield* mcpCall(agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: CALLBACK_URL, secret },
          cursor: initial.cursor,
        });

        const refreshedEnv = yield* bodyOf(refreshedRes, RpcEnvelope);
        const refreshed = yield* decodeSubscribe(refreshedEnv.result);

        assert.equal(refreshed.id, initial.id);
        assert.equal(refreshed.cursor, initial.cursor);

        const queued = first(
          db.sql.exec<{ readonly n: number }>(
            "SELECT count(*) AS n FROM event_deliveries WHERE subscription_id = ?",
            initial.id,
          ),
        )?.n;

        assert.equal(queued, 1);

        yield* events.onAlarm;
        const firstDelivered = Option.getOrThrow(Arr.get(receiver.captured, 1));
        const delivered1 = yield* decodeEvent(firstDelivered.body);

        // Expire the subscription, then produce 2 events while expired.
        db.sql.exec("UPDATE event_subscriptions SET expires_at = 0 WHERE id = ?", initial.id);
        yield* events.onAlarm;

        yield* upload(device, "missed-0001", pngOfSize(64));
        yield* upload(device, "missed-0002", pngOfSize(64));

        // Re-subscribe with saved cursor -> replays the 2 missed events, truncated: false.
        const replayedRes = yield* mcpCall(agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: CALLBACK_URL, secret },
          cursor: delivered1.cursor,
        });

        const replayedEnv = yield* bodyOf(replayedRes, RpcEnvelope);
        const replayed = yield* decodeSubscribe(replayedEnv.result);

        assert.equal(replayed.id, initial.id);
        assert.equal(replayed.truncated, false);
        assert.equal(replayed.cursor, delivered1.cursor);

        yield* events.onAlarm;
        assert.equal(receiver.captured.length, 4); // 1 verification + 1 initial + 2 replayed

        // Now expire again and push past retention limit (3 retained events -> prune old ones).
        db.sql.exec("UPDATE event_subscriptions SET expires_at = 0 WHERE id = ?", initial.id);
        yield* events.onAlarm;

        yield* Effect.forEach(
          [0, 1, 2, 3],
          (i) =>
            Effect.map(upload(device, `trunc-000${i}`, pngOfSize(64)), (uploaded) => {
              assert.equal(uploaded.status, 202);
            }),
          { concurrency: 1 },
        );

        const truncatedRes = yield* mcpCall(agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: CALLBACK_URL, secret },
          cursor: delivered1.cursor,
        });

        const truncatedEnv = yield* bodyOf(truncatedRes, RpcEnvelope);
        const truncated = yield* decodeSubscribe(truncatedEnv.result);

        assert.equal(truncated.truncated, true);
      }),
      host,
    );
  });

  it("shares the Durable Object alarm safely with R2Blobs, isolates slow receivers, and enforces workspace limits without failing notes", () => {
    const slowDelivered: Array<string> = [];
    const fastDelivered: Array<string> = [];

    const receiver = makeReceiver((item) => {
      const challenge = decodeVerification(item.body);

      if (Option.isSome(challenge)) {
        return Effect.map(
          jsonText({ challenge: challenge.value.challenge }),
          (text) =>
            new Response(text, {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        );
      }

      if (Str.endsWith("/slow")(item.url)) {
        slowDelivered.push(item.body);

        return Effect.never;
      }

      fastDelivered.push(item.body);

      return Effect.succeed(new Response("ok", { status: 200 }));
    });

    let scheduledAlarm: Option.Option<number> = Option.none();

    const host = {
      ...workerHost({
        allowedOrigins: ALLOWED,
        webhookFetch: Option.some(receiver.fetchImpl),
        deliveryTimeout: Duration.millis(50),
        queueLimits: {
          maxSubscriptionsPerWorkspace: 2,
          maxPendingPerSubscription: 2,
          maxPendingPerWorkspace: 4,
        },
      }),
      alarm: {
        getAlarm: () => {
          const current = Option.getOrNull(scheduledAlarm);

          return Effect.runPromise(Effect.succeed(current));
        },
        setAlarm: (at: number) => {
          scheduledAlarm = Option.some(at);

          return Effect.runPromise(Effect.void);
        },
      },
    };

    return inWorker(
      Effect.gen(function* () {
        const events = yield* WebhookEvents;
        const r2 = yield* R2Blobs;
        const db = yield* Database;
        const { agent, device } = yield* credentials;
        const secret = secretOf(0x41);

        // Clear the initial pairing wake so the alarm reflects the 24h subscription expiry.
        scheduledAlarm = Option.none();

        // 1. Subscribe slow and fast receivers (hitting maxSubscriptionsPerWorkspace = 2).
        const s1Res = yield* mcpCall(agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: `${CALLBACK_ORIGIN}/slow`, secret },
          ttlMs: Duration.toMillis(Duration.hours(24)),
        });

        const s1 = yield* bodyOf(s1Res, RpcEnvelope);

        const s2Res = yield* mcpCall(agent, "events/subscribe", {
          name: "annotation.created",
          delivery: { mode: "webhook", url: `${CALLBACK_ORIGIN}/fast`, secret },
          ttlMs: Duration.toMillis(Duration.hours(24)),
        });

        const s2 = yield* bodyOf(s2Res, RpcEnvelope);

        assert.equal(s1.error, undefined);
        assert.equal(s2.error, undefined);

        // Third subscription rejected cleanly with workspace limit error.
        const s3Res = yield* mcpCall(agent, "events/subscribe", {
          name: "device.paired",
          delivery: { mode: "webhook", url: `${CALLBACK_ORIGIN}/third`, secret },
        });

        const s3 = yield* bodyOf(s3Res, RpcEnvelope);

        assert.equal(s3.error?.code, -32016);

        // Alarm was set for 24h expiry. Now stage an orphan R2 object -> R2Blobs MUST move alarm earlier to ~15 min.
        const beforeOrphan = yield* Effect.promise(host.alarm.getAlarm);

        assert.ok(beforeOrphan !== null);

        host.bucket.failNext("delete", 3);

        const refused = yield* upload(device, "orphan-0001", pngOfSize(64), {
          projectKey: "not-allowed",
        });

        assert.equal(refused.status, 403);

        const afterOrphan = yield* Effect.promise(host.alarm.getAlarm);

        assert.ok(afterOrphan !== null && afterOrphan < beforeOrphan);

        // Send 102 notes (> DEFAULT_EVENT_QUEUE_LIMITS.maxPendingPerSubscription = 100):
        // note uploads MUST still succeed and the pending queue stays bounded!
        yield* Effect.forEach(
          Arr.makeBy(102, (i) => `cap-${Str.padStart(4, "0")(String(i))}`),
          (clientId) =>
            Effect.map(upload(device, clientId, pngOfSize(64)), (uploaded) => {
              assert.equal(uploaded.status, 202);
            }),
          { concurrency: 1 },
        );

        const pendingTotal = first(
          db.sql.exec<{ readonly n: number }>(
            "SELECT count(*) AS n FROM event_deliveries WHERE state = 'pending'",
          ),
        )?.n;

        // 2 subscriptions * 100 cap = 200 (not 204).
        assert.equal(pendingTotal, 200);

        // Now run alarm: slow times out, fast succeeds on every pass, and R2Blobs sweep still works!
        const now = yield* Clock.currentTimeMillis;

        db.sql.exec(
          "UPDATE r2_objects SET created_at = ?",
          now - Duration.toMillis(Duration.hours(1)),
        );
        yield* events.onAlarm;
        yield* r2.sweep;

        assert.equal(fastDelivered.length, 4);
        assert.equal(slowDelivered.length, 1);
        assert.equal(host.bucket.objects.size, 102, "orphan deleted while stored notes kept");
      }),
      host,
    );
  });

  it("reclaims an interrupted in-flight delivery after a restart with the same eventId and fresh signature", () => {
    const receiver = makeReceiver();

    const sharedHost = workerHost({
      allowedOrigins: ALLOWED,
      webhookFetch: Option.some(receiver.fetchImpl),
    });

    const secret = secretOf(0x51);
    let stuckEventId = "";

    return Effect.gen(function* () {
      // Isolate 1: subscribe, write event, and leave row stuck in 'delivering' (simulated mid-delivery crash).
      yield* Effect.promise(() =>
        inWorker(
          Effect.gen(function* () {
            const db = yield* Database;
            const { agent, device } = yield* credentials;

            yield* mcpCall(agent, "events/subscribe", {
              name: "annotation.created",
              delivery: { mode: "webhook", url: CALLBACK_URL, secret },
            });
            yield* upload(device, "crash-0001", pngOfSize(64));

            const row = first(
              db.sql.exec<{ readonly event_id: string; readonly event_seq: number }>(
                "SELECT event_id, event_seq FROM event_deliveries LIMIT 1",
              ),
            );

            assert.ok(row !== undefined);
            stuckEventId = row.event_id;
            db.sql.exec(
              "UPDATE event_deliveries SET state = 'delivering' WHERE event_seq = ?",
              row.event_seq,
            );
          }),
          sharedHost,
        ),
      );

      // Isolate 2 (fresh WebhookEvents instance on the SAME durable storage): reclaims immediately on alarm!
      yield* Effect.promise(() =>
        inWorker(
          Effect.gen(function* () {
            const events = yield* WebhookEvents;

            yield* events.onAlarm;
          }),
          sharedHost,
        ),
      );

      const delivered = Arr.drop(receiver.captured, 1);

      assert.equal(delivered.length, 1);
      const item = Option.getOrThrow(Arr.head(delivered));

      assert.equal(item.headers["webhook-id"], stuckEventId);
      verifyWithStandardWebhooks(secret, item);
    }).pipe(Effect.runPromise);
  });
});
