import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Option, Order, Predicate, Schema } from "effect";
import * as Arr from "effect/Array";
import { Base64 } from "effect/encoding";
import * as Str from "effect/String";
import { Database, first, type SqlNull } from "../src/core/sql.ts";
import { jsonText } from "../src/core/json.ts";
import type { WebhookFetch } from "../src/mcp/eventEgress.ts";
import { WebhookEvents } from "../src/mcp/events.ts";
import { pngOfSize } from "./fixtures/memory.ts";
import {
  bearer,
  bodyOf,
  credentials,
  inWorker,
  ORIGIN,
  send,
  upload,
  workerHost,
} from "./fixtures/worker.ts";

/**
 * A subscriber that was down replays from its cursor and gets every event it missed: those whose
 * retries ran out and those a queue cap refused, never one it already has. No cursor moves past an
 * event it can still get, and a replay a cap cut short says so.
 */

const CALLBACK_ORIGIN = "https://hooks.receiver.example";

const SECRET = `whsec_${Base64.encode(new Uint8Array(32).fill(7))}`;

const Verification = Schema.Struct({
  type: Schema.Literal("verification"),
  challenge: Schema.String,
});

const Delivered = Schema.Struct({
  data: Schema.Struct({ annotationId: Schema.String }),
});

const Subscribed = Schema.Struct({
  result: Schema.Struct({ cursor: Schema.String, truncated: Schema.Boolean }),
});

const decodeVerification = Schema.decodeOption(Schema.fromJsonString(Verification));

const decodeDelivered = Schema.decodeOption(Schema.fromJsonString(Delivered));

/** A receiver that answers challenges always and events with `status` when not up. */
const receiver = () => {
  const state = { up: true, failStatus: 503, deliveries: 0, received: Array.of<string>() };

  const answer = (status: number, body: string) =>
    new Response(body, { status, headers: { "content-type": "application/json" } });

  const fetchImpl: WebhookFetch = (_url, init) => {
    const body = Predicate.isString(init.body) ? init.body : "";
    const challenge = decodeVerification(body);

    if (Option.isSome(challenge)) {
      return Effect.runPromise(
        Effect.map(jsonText({ challenge: challenge.value.challenge }), (text) => answer(200, text)),
      );
    }

    state.deliveries += 1;

    if (!state.up) return Promise.resolve(answer(state.failStatus, "{}"));

    Option.map(decodeDelivered(body), ({ data }) => state.received.push(data.annotationId));

    return Promise.resolve(answer(200, "{}"));
  };

  return { state, fetchImpl };
};

const subscribe = (agent: string, cursor?: string) =>
  Effect.gen(function* () {
    const delivery = { mode: "webhook", url: `${CALLBACK_ORIGIN}/replay`, secret: SECRET };

    const params =
      cursor === undefined
        ? { name: "annotation.created", delivery }
        : { name: "annotation.created", delivery, cursor };

    const body = yield* jsonText({ jsonrpc: "2.0", id: 1, method: "events/subscribe", params });

    const response = yield* send("/mcp", {
      method: "POST",
      headers: { ...bearer(agent), "content-type": "application/json", origin: ORIGIN },
      body,
    });

    const { result } = yield* bodyOf(response, Subscribed);

    return result;
  });

/** Runs the alarm, every retry due at once, until no delivery waits. */
const drain = Effect.gen(function* () {
  const events = yield* WebhookEvents;
  const db = yield* Database;

  const waiting = () =>
    first(
      db.sql.exec<{ n: number }>(
        "SELECT count(*) AS n FROM event_deliveries WHERE state IN ('pending', 'delivering')",
      ),
    )?.n ?? 0;

  yield* Effect.whileLoop({
    while: () => waiting() > 0,
    body: () =>
      Effect.andThen(
        Effect.sync(() =>
          db.sql.exec("UPDATE event_deliveries SET next_attempt_at = 0 WHERE state = 'pending'"),
        ),
        events.onAlarm,
      ),
    step: () => undefined,
  });
});

const notes = (device: string, prefix: string, count: number) =>
  Effect.forEach(
    Arr.makeBy(count, (n) => `${prefix}-${Str.padStart(4, "0")(String(n))}`),
    (clientId) => upload(device, clientId, pngOfSize(64)),
    { concurrency: 1 },
  );

const sorted = Arr.sort(Order.String);

const promptIds = Effect.map(Database, (db) =>
  sorted(Arr.map(db.sql.exec<{ id: string }>("SELECT id FROM prompts").toArray(), ({ id }) => id)),
);

const options = (fetchImpl: WebhookFetch) => ({
  allowedOrigins: new Set([CALLBACK_ORIGIN]),
  webhookFetch: Option.some(fetchImpl),
  maxDeliveryAttempts: 2,
});

describe("event replay after an outage", () => {
  it("resends deliveries whose retries ran out, and none that arrived", () => {
    const { state, fetchImpl } = receiver();
    const host = workerHost(options(fetchImpl));

    return inWorker(
      Effect.gen(function* () {
        const { agent, device } = yield* credentials;
        const initial = yield* subscribe(agent);

        yield* notes(device, "before", 1);
        yield* drain;

        state.up = false;
        yield* notes(device, "outage", 2);
        yield* drain;

        const refreshed = yield* subscribe(agent);

        state.up = true;
        const replayed = yield* subscribe(agent, initial.cursor);

        assert.equal(replayed.truncated, false);
        yield* drain;

        const ids = yield* promptIds;
        const db = yield* Database;

        const firstFailed = first(
          db.sql.exec<{ seq: number }>(
            "SELECT seq FROM events WHERE name = 'annotation.created' ORDER BY seq LIMIT 1 OFFSET 1",
          ),
        )?.seq;

        assert.deepEqual(sorted(state.received), ids, "each note arrived once");
        assert.equal(
          refreshed.cursor,
          `c_${(firstFailed ?? 0) - 1}`,
          "no cursor moved past the failed ones",
        );
      }),
      host,
    );
  });

  it("keeps an event a queue cap refused, and resends it on replay", () => {
    const { state, fetchImpl } = receiver();
    const host = workerHost(options(fetchImpl));

    return inWorker(
      Effect.gen(function* () {
        const { agent, device } = yield* credentials;

        yield* subscribe(agent);

        // One more than the 100 a subscription may have waiting.
        state.up = false;
        yield* notes(device, "capped", 101);
        state.up = true;
        yield* drain;

        assert.equal(state.received.length, 100);

        const refreshed = yield* subscribe(agent);
        const replayed = yield* subscribe(agent, refreshed.cursor);

        yield* drain;

        const ids = yield* promptIds;

        assert.equal(replayed.truncated, false);
        assert.deepEqual(sorted(state.received), ids, "the refused event came on replay, once");
      }),
      host,
    );
  });

  it("says a replay a cap cut short is truncated, and keeps its cursor before the rest", () => {
    const { state, fetchImpl } = receiver();

    const host = workerHost({
      ...options(fetchImpl),
      queueLimits: {
        maxSubscriptionsPerWorkspace: 4,
        maxPendingPerSubscription: 2,
        maxPendingPerWorkspace: 8,
      },
    });

    return inWorker(
      Effect.gen(function* () {
        const { agent, device } = yield* credentials;
        const initial = yield* subscribe(agent);

        state.up = false;
        yield* notes(device, "short", 2);
        yield* drain;
        yield* notes(device, "short-late", 1);

        state.up = true;
        const cut = yield* subscribe(agent, initial.cursor);

        assert.equal(cut.truncated, true, "the cap left an event unsent");
        yield* drain;

        const rest = yield* subscribe(agent, cut.cursor);

        assert.equal(rest.truncated, false);
        yield* drain;

        const ids = yield* promptIds;

        assert.deepEqual(sorted(state.received), ids);
      }),
      host,
    );
  });

  it("never replays an event whose delivery received a terminal 413", () => {
    const { state, fetchImpl } = receiver();
    const host = workerHost(options(fetchImpl));

    return inWorker(
      Effect.gen(function* () {
        const { agent, device } = yield* credentials;
        const initial = yield* subscribe(agent);

        state.up = false;
        state.failStatus = 413;
        yield* notes(device, "too-large", 1);
        yield* drain;

        assert.equal(state.deliveries, 1, "413 is not retried");

        state.failStatus = 503;
        yield* notes(device, "transient", 1);
        yield* drain;

        const deliveriesBeforeReplay = state.deliveries;

        state.up = true;
        const replayed = yield* subscribe(agent, initial.cursor);

        assert.equal(replayed.truncated, false);
        yield* drain;

        const db = yield* Database;

        const rows = db.sql
          .exec<{
            readonly state: string;
            readonly last_status: number | SqlNull;
            readonly last_error: string | SqlNull;
          }>("SELECT state, last_status, last_error FROM event_deliveries ORDER BY event_seq ASC")
          .toArray();

        assert.equal(state.deliveries, deliveriesBeforeReplay + 1, "only the 503 event replayed");
        assert.equal(state.received.length, 1, "only the transient event was delivered on replay");
        assert.deepEqual(rows[0], {
          state: "failed",
          last_status: 413,
          last_error: "payload_too_large",
        });
        assert.equal(rows[1]?.state, "delivered");
      }),
      host,
    );
  });
});
