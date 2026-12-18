// Official MCP Events protocol (webhook delivery) on Manual Cloud (docs/EVENTS.md).
//
// Advertised only when MANUAL_EVENT_ORIGINS is non-empty.
// Subscriptions are owned by the authenticated principal (agentId), stored in the workspace's
// private SQLite with their signing secrets, verified via a signed challenge before activation,
// and delivered asynchronously from the workspace's Durable Object alarm.

import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Ref,
  Result,
  Schema,
} from "effect";
import * as Arr from "effect/Array";
import { Mac, SecureRandom } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { FetchHttpClient } from "effect/http";

import type { AlarmLike } from "../cloudflare/r2Blobs.ts";
import { Database, first, type SpaceSql, type SqlNull } from "../core/sql.ts";
import { AppError, attempt } from "../core/errors.ts";
import {
  decodeEventFilters,
  DEFAULT_EVENT_QUEUE_LIMITS,
  DEFAULT_EVENT_RETENTION,
  requeueDelivery,
  UNDELIVERED,
  EVENT_DEFINITIONS,
  EventName,
  formatCursor,
  latestEventSeq,
  matchesEventFilters,
  parseCursor,
  pruneEvents,
  prunedThroughSeq,
  purgeExpiredSubscriptions,
  purgePrincipalSubscriptions,
  subscriptionIdFor,
  type EventFilters,
  type EventQueueLimits,
  type EventRetentionLimits,
  type EventRow,
} from "../core/eventLog.ts";
import { canonicalJson } from "../core/ids.ts";
import { jsonText, parseJson } from "../core/json.ts";
import { EgressError, postWebhook, validateCallbackUrl, type WebhookFetch } from "./eventEgress.ts";
import { decodeWebhookSecret, signWebhookPayload, timingSafeStringEqual } from "./eventSigning.ts";
import type { RpcId, RpcResponse } from "./server.ts";

export interface WebhookEventsOptions {
  readonly allowedOrigins: ReadonlySet<string>;
  readonly alarm: AlarmLike;
  /** Injectable HTTP client for webhook verification and delivery; defaults to Effect's Fetch. */
  readonly webhookFetch?: Option.Option<WebhookFetch>;
  readonly defaultTtlMs?: number;
  readonly minTtlMs?: number;
  readonly maxTtlMs?: number;
  readonly rotationWindowMs?: number;
  readonly verificationCacheMs?: number;
  readonly verificationTimeout?: Duration.Duration;
  readonly deliveryTimeout?: Duration.Duration;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxDeliveryAttempts?: number;
  readonly staleDeliveryMs?: number;
  readonly retention?: EventRetentionLimits;
  readonly queueLimits?: EventQueueLimits;
}

interface ResolvedConfig {
  readonly allowedOrigins: ReadonlySet<string>;
  readonly alarm: AlarmLike;
  readonly fetchImpl: WebhookFetch;
  readonly defaultTtlMs: number;
  readonly minTtlMs: number;
  readonly maxTtlMs: number;
  readonly rotationWindowMs: number;
  readonly verificationCacheMs: number;
  readonly verificationTimeout: Duration.Duration;
  readonly deliveryTimeout: Duration.Duration;
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly maxDeliveryAttempts: number;
  readonly staleDeliveryMs: number;
  readonly retention: EventRetentionLimits;
  readonly queueLimits: EventQueueLimits;
}

const MAX_EVENT_PAYLOAD_BYTES = 256 * 1024;

const MAX_VERIFICATION_RESPONSE_BYTES = 8 * 1024;

const MAX_ALARM_PASSES = 4;

const ALARM_BUDGET_MS = 8_000;

const DELIVERY_BATCH_SIZE = 8;

const DELIVERY_CONCURRENCY = 4;

const CALLBACK_ENDPOINT_ERROR = -32015;

const SUBSCRIPTION_LIMIT_ERROR = -32016;

const JsonString = Schema.fromJsonString(Schema.Json);

const decodeJsonOption = Schema.decodeOption(JsonString);

const isoTime = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

const utf8ByteLength = (text: string): number => new TextEncoder().encode(text).byteLength;

const resolveConfig = (
  options: WebhookEventsOptions,
  defaultFetch: WebhookFetch,
): ResolvedConfig => ({
  allowedOrigins: options.allowedOrigins,
  alarm: options.alarm,
  fetchImpl: Option.getOrElse(options.webhookFetch ?? Option.none(), () => defaultFetch),
  defaultTtlMs: options.defaultTtlMs ?? Duration.toMillis(Duration.hours(24)),
  minTtlMs: options.minTtlMs ?? Duration.toMillis(Duration.seconds(1)),
  maxTtlMs: options.maxTtlMs ?? Duration.toMillis(Duration.days(7)),
  rotationWindowMs: options.rotationWindowMs ?? Duration.toMillis(Duration.minutes(5)),
  verificationCacheMs: options.verificationCacheMs ?? Duration.toMillis(Duration.hours(1)),
  verificationTimeout: options.verificationTimeout ?? Duration.seconds(4),
  deliveryTimeout: options.deliveryTimeout ?? Duration.seconds(5),
  baseBackoffMs: options.baseBackoffMs ?? Duration.toMillis(Duration.seconds(1)),
  maxBackoffMs: options.maxBackoffMs ?? Duration.toMillis(Duration.minutes(2)),
  maxDeliveryAttempts: options.maxDeliveryAttempts ?? 7,
  staleDeliveryMs: options.staleDeliveryMs ?? Duration.toMillis(Duration.seconds(30)),
  retention: options.retention ?? DEFAULT_EVENT_RETENTION,
  queueLimits: options.queueLimits ?? DEFAULT_EVENT_QUEUE_LIMITS,
});

const alarmFailed = (cause: unknown) =>
  new AppError({ status: 503, code: "alarm_unavailable", message: "Alarm failed", cause });

const signingFailed = (cause: unknown) =>
  new AppError({ status: 500, code: "signing_failed", message: "Webhook signing failed", cause });

const rpcOk = <A>(id: RpcId, result: A): RpcResponse<A> => ({ jsonrpc: "2.0", id, result });

const rpcFail = (
  id: RpcId,
  code: number,
  message: string,
  data?: Schema.Json,
): RpcResponse<never> => ({
  jsonrpc: "2.0",
  id,
  error: data === undefined ? { code, message } : { code, message, data },
});

const ListParams = Schema.Struct({
  cursor: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
});

const SubscribeParams = Schema.Struct({
  name: EventName,
  arguments: Schema.optionalKey(Schema.Json),
  delivery: Schema.Struct({
    mode: Schema.Literal("webhook"),
    url: Schema.NonEmptyString,
    secret: Schema.NonEmptyString,
  }),
  ttlMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(Schema.NullOr, Schema.optionalKey),
  cursor: Schema.String.pipe(Schema.NullOr, Schema.optionalKey),
});

const UnsubscribeParams = Schema.Struct({
  name: EventName,
  arguments: Schema.optionalKey(Schema.Json),
  delivery: Schema.Struct({
    mode: Schema.Literal("webhook"),
    url: Schema.NonEmptyString,
  }),
});

const ChallengeBody = Schema.Struct({ challenge: Schema.String });

type SubscriptionRow = {
  readonly id: string;
  readonly principal_id: string;
  readonly name: EventName;
  readonly arguments_json: string;
  readonly callback_url: string;
  readonly secret: string;
  readonly previous_secret: string | SqlNull;
  readonly previous_secret_until: number | SqlNull;
  readonly expires_at: number | SqlNull;
};

type DueDeliveryRow = {
  readonly subscription_id: string;
  readonly event_seq: number;
  readonly event_id: string;
  readonly attempts: number;
};

type MinRow = {
  readonly value: number | SqlNull;
};

type CountRow = {
  readonly n: number;
};

type RequestedTtl =
  | { readonly kind: "omitted" }
  | { readonly kind: "unbounded" }
  | { readonly kind: "bounded"; readonly ms: number };

const requestedTtlOf = (raw: Option.Option<number | SqlNull>): RequestedTtl =>
  Option.match(raw, {
    onNone: () => ({ kind: "omitted" }),
    onSome: (value) => (value === null ? { kind: "unbounded" } : { kind: "bounded", ms: value }),
  });

/** Single principal-liveness check: active agent credential or active OAuth grant. */
const isPrincipalActive = (db: SpaceSql, principalId: string): boolean =>
  first(
    db.sql.exec<{ readonly found: number }>(
      `SELECT 1 AS found FROM credentials WHERE id = ? AND revoked_at IS NULL
     UNION ALL
     SELECT 1 AS found FROM oauth_grants WHERE id = ? AND revoked_at IS NULL
     LIMIT 1`,
      principalId,
      principalId,
    ),
  ) !== undefined;

const deleteSubscription = (db: SpaceSql, subscriptionId: string): void => {
  db.sql.exec("DELETE FROM event_deliveries WHERE subscription_id = ?", subscriptionId);
  db.sql.exec("DELETE FROM event_subscriptions WHERE id = ?", subscriptionId);
};

const safeSubscriptionCursor = (db: SpaceSql, subscriptionId: string): string => {
  const minPending = first(
    db.sql.exec<MinRow>(
      `SELECT min(event_seq) AS value FROM event_deliveries
     WHERE subscription_id = ? AND ${UNDELIVERED}`,
      subscriptionId,
    ),
  )?.value;

  const seq = minPending !== null && minPending !== undefined ? minPending - 1 : latestEventSeq(db);

  return formatCursor(Math.max(0, seq));
};

const safeDeliveryCursor = (db: SpaceSql, subscriptionId: string, eventSeq: number): string => {
  const minEarlier = first(
    db.sql.exec<MinRow>(
      `SELECT min(event_seq) AS value FROM event_deliveries
     WHERE subscription_id = ? AND ${UNDELIVERED} AND event_seq < ?`,
      subscriptionId,
      eventSeq,
    ),
  )?.value;

  const seq = minEarlier !== null && minEarlier !== undefined ? minEarlier - 1 : eventSeq;

  return formatCursor(Math.max(0, seq));
};

const nextNeededAlarmTime = (
  db: SpaceSql,
  now: number,
  staleDeliveryMs: number,
): Option.Option<number> => {
  const candidates = Arr.getSomes([
    Option.fromNullishOr(
      first(
        db.sql.exec<MinRow>(
          "SELECT min(next_attempt_at) AS value FROM event_deliveries WHERE state = 'pending'",
        ),
      )?.value,
    ),
    Option.map(
      Option.fromNullishOr(
        first(
          db.sql.exec<MinRow>(
            "SELECT min(updated_at) AS value FROM event_deliveries WHERE state = 'delivering'",
          ),
        )?.value,
      ),
      (updatedAt) => updatedAt + staleDeliveryMs,
    ),
    Option.fromNullishOr(
      first(
        db.sql.exec<MinRow>(
          "SELECT min(expires_at) AS value FROM event_subscriptions WHERE expires_at IS NOT NULL",
        ),
      )?.value,
    ),
    Option.fromNullishOr(
      first(
        db.sql.exec<MinRow>(
          "SELECT min(previous_secret_until) AS value FROM event_subscriptions WHERE previous_secret_until IS NOT NULL",
        ),
      )?.value,
    ),
  ]);

  if (candidates.length === 0) return Option.none();

  return Option.some(Math.max(now, Math.min(...candidates)));
};

const armEarlier = (alarm: AlarmLike, at: number) =>
  Effect.gen(function* () {
    const pending = yield* Effect.tryPromise({ try: () => alarm.getAlarm(), catch: alarmFailed });

    if (Option.exists(Option.fromNullOr(pending), (existing) => existing <= at)) return;

    yield* Effect.tryPromise({ try: () => alarm.setAlarm(at), catch: alarmFailed });
  });

const verifyCallback = Effect.fn("WebhookEvents.verifyCallback")(function* (
  config: ResolvedConfig,
  crypto: {
    readonly mac: (typeof Mac.Mac)["Service"];
    readonly random: (typeof SecureRandom.SecureRandom)["Service"];
  },
  input: {
    readonly subscriptionId: string;
    readonly url: string;
    readonly secretBytes: Uint8Array;
  },
) {
  const challengeBytes = yield* crypto.random.randomBytes(24);
  const idBytes = yield* crypto.random.randomBytes(9);
  const challenge = Base64Url.encode(challengeBytes);
  const webhookId = `msg_verification_${Base64Url.encode(idBytes)}`;
  const now = yield* Clock.currentTimeMillis;
  const timestampSeconds = Math.floor(now / 1000);
  const body = yield* jsonText({ type: "verification", challenge });

  const signature = yield* signWebhookPayload(crypto.mac, {
    eventId: webhookId,
    timestampSeconds,
    body,
    secrets: [input.secretBytes],
  }).pipe(Effect.mapError(signingFailed));

  const posted = yield* postWebhook({
    url: input.url,
    allowedOrigins: config.allowedOrigins,
    headers: {
      "Content-Type": "application/json",
      "webhook-id": webhookId,
      "webhook-timestamp": String(timestampSeconds),
      "webhook-signature": signature,
      "X-MCP-Subscription-Id": input.subscriptionId,
    },
    body,
    timeout: config.verificationTimeout,
    maxResponseBytes: MAX_VERIFICATION_RESPONSE_BYTES,
    readResponseBody: true,
    fetchImpl: config.fetchImpl,
  }).pipe(Effect.result);

  if (Result.isFailure(posted)) {
    return Result.fail<Schema.Json>({ reason: posted.failure.reason });
  }

  const response = posted.success;

  if (response.status < 200 || response.status >= 300) {
    return Result.fail<Schema.Json>({ reason: "http_status", status: response.status });
  }

  const parsed = yield* parseJson(response.body).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ChallengeBody)),
    Effect.option,
  );

  if (Option.isNone(parsed) || !timingSafeStringEqual(parsed.value.challenge, challenge)) {
    return Result.fail<Schema.Json>({ reason: "challenge_failed" });
  }

  return Result.succeed(undefined);
});

const grantedTtlOf = (config: ResolvedConfig, requested: RequestedTtl): number => {
  switch (requested.kind) {
    case "omitted":
      return config.defaultTtlMs;
    case "unbounded":
      return config.maxTtlMs;
    case "bounded":
      return Math.min(config.maxTtlMs, Math.max(config.minTtlMs, requested.ms));
  }
};

const replayMatchingEvents = (
  db: SpaceSql,
  input: {
    readonly subscriptionId: string;
    readonly name: EventName;
    readonly filters: EventFilters;
    readonly afterSeq: number;
    readonly now: number;
  },
  limits: EventQueueLimits,
): boolean => {
  const rows = db.sql
    .exec<EventRow>(
      "SELECT * FROM events WHERE name = ? AND seq > ? ORDER BY seq ASC",
      input.name,
      input.afterSeq,
    )
    .toArray();

  const matching = Arr.filter(rows, (row) =>
    matchesEventFilters(input.filters, {
      sessionId: Option.fromNullOr(row.session_id),
      documentId: Option.fromNullOr(row.document_id),
    }),
  );

  // Retryable failed deliveries are sent again; delivered and terminal-failure ones are kept as-is.
  const outcomes = Arr.map(matching, (row) =>
    requeueDelivery(
      db,
      { subscriptionId: input.subscriptionId, eventSeq: row.seq, eventId: row.id, now: input.now },
      limits,
    ),
  );

  return Arr.contains(outcomes, "full");
};

const encodeFilters = (filters: EventFilters): string => canonicalJson(filters);

const upsertSubscription = (
  db: SpaceSql,
  config: ResolvedConfig,
  input: {
    readonly id: string;
    readonly principalId: string;
    readonly name: EventName;
    readonly filters: EventFilters;
    readonly callbackUrl: string;
    readonly secret: string;
    readonly requestedTtl: RequestedTtl;
    readonly cursorSeq: Option.Option<number>;
    readonly verifiedNow: boolean;
    readonly now: number;
  },
): Result.Result<
  {
    readonly id: string;
    readonly refreshBefore: string;
    readonly cursor: string;
    readonly truncated: boolean;
  },
  { readonly code: number; readonly message: string }
> =>
  db.transactionSync(() => {
    purgeExpiredSubscriptions(db, input.now);
    pruneEvents(db, input.now, config.retention);

    if (!isPrincipalActive(db, input.principalId)) {
      return Result.fail({ code: -32000, message: "Credential has been revoked" });
    }

    const existing = first(
      db.sql.exec<SubscriptionRow>("SELECT * FROM event_subscriptions WHERE id = ?", input.id),
    );

    if (existing === undefined) {
      const total =
        first(db.sql.exec<CountRow>("SELECT count(*) AS n FROM event_subscriptions"))?.n ?? 0;

      if (total >= config.queueLimits.maxSubscriptionsPerWorkspace) {
        return Result.fail({
          code: SUBSCRIPTION_LIMIT_ERROR,
          message: "Workspace subscription limit reached",
        });
      }
    }

    if (input.verifiedNow) {
      db.sql.exec(
        `INSERT OR REPLACE INTO event_verifications (principal_id, callback_url, verified_at, expires_at)
         VALUES (?, ?, ?, ?)`,
        input.principalId,
        input.callbackUrl,
        input.now,
        input.now + config.verificationCacheMs,
      );
    }

    const expiresAt = input.now + grantedTtlOf(config, input.requestedTtl);
    const rotated = existing !== undefined && existing.secret !== input.secret;

    const previousSecret = rotated
      ? existing.secret
      : existing !== undefined &&
          existing.previous_secret !== null &&
          existing.previous_secret_until !== null &&
          existing.previous_secret_until >= input.now
        ? existing.previous_secret
        : null;

    const previousSecretUntil = rotated
      ? input.now + config.rotationWindowMs
      : previousSecret !== null && existing !== undefined
        ? existing.previous_secret_until
        : null;

    if (existing === undefined) {
      db.sql.exec(
        `INSERT INTO event_subscriptions
           (id, principal_id, name, arguments_json, callback_url, secret,
            previous_secret, previous_secret_until, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        input.id,
        input.principalId,
        input.name,
        encodeFilters(input.filters),
        input.callbackUrl,
        input.secret,
        previousSecret,
        previousSecretUntil,
        expiresAt,
        input.now,
        input.now,
      );
    } else {
      db.sql.exec(
        `UPDATE event_subscriptions
         SET secret = ?, previous_secret = ?, previous_secret_until = ?, expires_at = ?, updated_at = ?
         WHERE id = ?`,
        input.secret,
        previousSecret,
        previousSecretUntil,
        expiresAt,
        input.now,
        input.id,
      );
    }

    const pruned = prunedThroughSeq(db);
    const lost = Option.exists(input.cursorSeq, (seq) => seq < pruned);

    const refused =
      Option.isSome(input.cursorSeq) &&
      replayMatchingEvents(
        db,
        {
          subscriptionId: input.id,
          name: input.name,
          filters: input.filters,
          afterSeq: input.cursorSeq.value,
          now: input.now,
        },
        config.queueLimits,
      );

    return Result.succeed({
      id: input.id,
      refreshBefore: isoTime(expiresAt),
      cursor: safeSubscriptionCursor(db, input.id),
      // Also when a queue cap left events unsent: the cursor stays before them for a later replay.
      truncated: lost || refused,
    });
  });

const prepareDeliveryAttempt = (
  db: SpaceSql,
  candidate: DueDeliveryRow,
  now: number,
): Option.Option<{
  readonly subscriptionId: string;
  readonly eventSeq: number;
  readonly eventId: string;
  readonly callbackUrl: string;
  readonly body: string;
  readonly secrets: ReadonlyArray<Uint8Array>;
}> =>
  db.transactionSync(() => {
    const sub = first(
      db.sql.exec<SubscriptionRow>(
        "SELECT * FROM event_subscriptions WHERE id = ?",
        candidate.subscription_id,
      ),
    );

    if (sub === undefined) return Option.none();

    if (
      !isPrincipalActive(db, sub.principal_id) ||
      (sub.expires_at !== null && sub.expires_at <= now)
    ) {
      deleteSubscription(db, sub.id);

      return Option.none();
    }

    const eventRow = first(
      db.sql.exec<EventRow>("SELECT * FROM events WHERE seq = ?", candidate.event_seq),
    );

    if (eventRow === undefined) {
      db.sql.exec(
        `UPDATE event_deliveries SET state = 'failed', last_error = 'event_pruned', updated_at = ?
         WHERE subscription_id = ? AND event_seq = ?`,
        now,
        candidate.subscription_id,
        candidate.event_seq,
      );

      return Option.none();
    }

    const primary = decodeWebhookSecret(sub.secret);

    if (Result.isFailure(primary)) {
      deleteSubscription(db, sub.id);

      return Option.none();
    }

    const secrets: Array<Uint8Array> = [primary.success];

    if (sub.previous_secret !== null && sub.previous_secret_until !== null) {
      if (now <= sub.previous_secret_until) {
        const previous = decodeWebhookSecret(sub.previous_secret);

        if (Result.isSuccess(previous)) secrets.push(previous.success);
      } else {
        db.sql.exec(
          "UPDATE event_subscriptions SET previous_secret = NULL, previous_secret_until = NULL WHERE id = ?",
          sub.id,
        );
      }
    }

    const cursor = safeDeliveryCursor(db, sub.id, eventRow.seq);
    const data = decodeJsonOption(eventRow.data_json);

    if (Option.isNone(data)) {
      db.sql.exec(
        `UPDATE event_deliveries SET state = 'failed', last_error = 'invalid_event_data', updated_at = ?
         WHERE subscription_id = ? AND event_seq = ?`,
        now,
        candidate.subscription_id,
        candidate.event_seq,
      );

      return Option.none();
    }

    const body = canonicalJson({
      eventId: candidate.event_id,
      name: eventRow.name,
      timestamp: isoTime(eventRow.created_at),
      data: data.value,
      cursor,
    });

    if (utf8ByteLength(body) > MAX_EVENT_PAYLOAD_BYTES) {
      db.sql.exec(
        `UPDATE event_deliveries SET state = 'failed', last_error = 'payload_too_large', updated_at = ?
         WHERE subscription_id = ? AND event_seq = ?`,
        now,
        candidate.subscription_id,
        candidate.event_seq,
      );

      return Option.none();
    }

    db.sql.exec(
      `UPDATE event_deliveries SET state = 'delivering', updated_at = ?
       WHERE subscription_id = ? AND event_seq = ?`,
      now,
      candidate.subscription_id,
      candidate.event_seq,
    );

    return Option.some({
      subscriptionId: sub.id,
      eventSeq: eventRow.seq,
      eventId: candidate.event_id,
      callbackUrl: sub.callback_url,
      body,
      secrets,
    });
  });

const recordRetryOrFail = (
  db: SpaceSql,
  config: ResolvedConfig,
  candidate: DueDeliveryRow,
  failure: {
    readonly status: number | SqlNull;
    readonly error: string;
    readonly settledAt: number;
  },
): void => {
  const attempts = candidate.attempts + 1;

  if (attempts >= config.maxDeliveryAttempts) {
    db.sql.exec(
      `UPDATE event_deliveries SET state = 'failed', attempts = ?, last_status = ?, last_error = ?, updated_at = ?
       WHERE subscription_id = ? AND event_seq = ?`,
      attempts,
      failure.status,
      failure.error,
      failure.settledAt,
      candidate.subscription_id,
      candidate.event_seq,
    );

    return;
  }

  const backoffMs = Math.min(config.maxBackoffMs, config.baseBackoffMs * 2 ** (attempts - 1));

  db.sql.exec(
    `UPDATE event_deliveries
     SET state = 'pending', attempts = ?, next_attempt_at = ?, last_status = ?, last_error = ?, updated_at = ?
     WHERE subscription_id = ? AND event_seq = ?`,
    attempts,
    failure.settledAt + backoffMs,
    failure.status,
    failure.error,
    failure.settledAt,
    candidate.subscription_id,
    candidate.event_seq,
  );
};

const settleDeliveryAttempt = (
  db: SpaceSql,
  config: ResolvedConfig,
  candidate: DueDeliveryRow,
  outcome: Result.Result<number, EgressError>,
  settledAt: number,
): void =>
  db.transactionSync(() => {
    const exists = first(
      db.sql.exec<{ readonly found: number }>(
        "SELECT 1 AS found FROM event_deliveries WHERE subscription_id = ? AND event_seq = ?",
        candidate.subscription_id,
        candidate.event_seq,
      ),
    );

    if (exists === undefined) return;

    if (Result.isSuccess(outcome)) {
      const status = outcome.success;

      if (status >= 200 && status < 300) {
        db.sql.exec(
          `UPDATE event_deliveries SET state = 'delivered', last_status = ?, last_error = NULL, updated_at = ?
           WHERE subscription_id = ? AND event_seq = ?`,
          status,
          settledAt,
          candidate.subscription_id,
          candidate.event_seq,
        );

        return;
      }

      if (status === 410) {
        deleteSubscription(db, candidate.subscription_id);

        return;
      }

      if (status === 413) {
        db.sql.exec(
          `UPDATE event_deliveries SET state = 'failed', last_status = 413, last_error = 'payload_too_large', updated_at = ?
           WHERE subscription_id = ? AND event_seq = ?`,
          settledAt,
          candidate.subscription_id,
          candidate.event_seq,
        );

        return;
      }

      recordRetryOrFail(db, config, candidate, {
        status,
        error: `http_${status}`,
        settledAt,
      });

      return;
    }

    const reason = outcome.failure.reason;

    if (reason === "origin_not_allowed") {
      deleteSubscription(db, candidate.subscription_id);

      return;
    }

    if (reason !== "timeout" && reason !== "network_error") {
      db.sql.exec(
        `UPDATE event_deliveries SET state = 'failed', last_status = ?, last_error = ?, updated_at = ?
         WHERE subscription_id = ? AND event_seq = ?`,
        outcome.failure.status ?? null,
        reason,
        settledAt,
        candidate.subscription_id,
        candidate.event_seq,
      );

      return;
    }

    recordRetryOrFail(db, config, candidate, {
      status: outcome.failure.status ?? null,
      error: reason,
      settledAt,
    });
  });

export interface EventRpcCall {
  readonly id: RpcId;
  readonly method: string;
  readonly params: Option.Option<Schema.Json>;
  readonly principalId: string;
}

const cryptoLayer = Mac.layerWebCrypto.pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));

export class WebhookEvents extends Context.Service<
  WebhookEvents,
  {
    readonly enabled: boolean;
    readonly handle: (
      call: EventRpcCall,
    ) => Effect.Effect<Option.Option<RpcResponse<Schema.Json>>, AppError>;
    readonly wake: Effect.Effect<void>;
    readonly onAlarm: Effect.Effect<void, AppError>;
    readonly purgePrincipal: (principalId: string) => Effect.Effect<void, AppError>;
  }
>()("manual/mcp/events/WebhookEvents") {
  static readonly disabledLayer = Layer.succeed(this, {
    enabled: false,
    handle: () => Effect.succeedNone,
    wake: Effect.void,
    onAlarm: Effect.void,
    purgePrincipal: () => Effect.void,
  });

  static readonly make = Effect.fn("WebhookEvents.make")(function* (options: WebhookEventsOptions) {
    if (options.allowedOrigins.size === 0) {
      return {
        enabled: false,
        handle: () => Effect.succeedNone,
        wake: Effect.void,
        onAlarm: Effect.void,
        purgePrincipal: () => Effect.void,
      };
    }

    const db = yield* Database;
    const defaultFetch = yield* FetchHttpClient.Fetch;
    const mac = yield* Mac.Mac;
    const random = yield* SecureRandom.SecureRandom;
    const config = resolveConfig(options, defaultFetch);
    const inFlight = yield* Ref.make<ReadonlySet<string>>(new Set());

    const scheduleNext = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const nextAt = yield* attempt(() => nextNeededAlarmTime(db, now, config.staleDeliveryMs));

      if (Option.isSome(nextAt)) yield* armEarlier(config.alarm, nextAt.value);
    });

    // Self-heal after a restart or crash between commit and setAlarm.
    yield* scheduleNext.pipe(
      Effect.catch((error) => Effect.logWarning("manual: event alarm init failed", error)),
    );

    const wake = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      yield* armEarlier(config.alarm, now);
    }).pipe(
      Effect.catch((error) => Effect.logWarning("manual: event alarm wake failed", error)),
      Effect.withSpan("WebhookEvents.wake"),
    );

    const handleList = (id: RpcId, params: Option.Option<Schema.Json>) => {
      if (Option.isNone(params)) return Effect.succeed(rpcOk(id, { events: EVENT_DEFINITIONS }));

      const decoded = Schema.decodeUnknownOption(ListParams)(params.value);

      if (
        Option.isNone(decoded) ||
        (decoded.value.cursor !== undefined && decoded.value.cursor !== null)
      ) {
        return Effect.succeed(rpcFail(id, -32602, "Invalid params for events/list"));
      }

      return Effect.succeed(rpcOk(id, { events: EVENT_DEFINITIONS }));
    };

    const handleSubscribe = Effect.fn("WebhookEvents.subscribe")(function* (call: EventRpcCall) {
      const decoded = Option.flatMap(call.params, Schema.decodeUnknownOption(SubscribeParams));

      if (Option.isNone(decoded)) {
        return rpcFail(call.id, -32602, "Invalid params for events/subscribe");
      }

      const params = decoded.value;
      const filters = decodeEventFilters(params.name, Option.fromUndefinedOr(params.arguments));

      if (Result.isFailure(filters)) return rpcFail(call.id, -32602, filters.failure);

      const secretBytes = decodeWebhookSecret(params.delivery.secret);

      if (Result.isFailure(secretBytes)) return rpcFail(call.id, -32602, secretBytes.failure);

      const validatedUrl = validateCallbackUrl(params.delivery.url, config.allowedOrigins);

      if (Result.isFailure(validatedUrl)) {
        return rpcFail(call.id, CALLBACK_ENDPOINT_ERROR, "Callback URL rejected", {
          reason: validatedUrl.failure,
        });
      }

      const cursorSeq = yield* attempt(() => {
        if (params.cursor === undefined || params.cursor === null) {
          return Result.succeed(Option.none<number>());
        }

        const parsed = parseCursor(params.cursor);

        if (Option.isNone(parsed)) return Result.fail("Invalid cursor");

        if (parsed.value > latestEventSeq(db)) return Result.fail("Cursor is ahead of event log");

        return Result.succeed(Option.some(parsed.value));
      });

      if (Result.isFailure(cursorSeq)) return rpcFail(call.id, -32602, cursorSeq.failure);

      const subscriptionId = subscriptionIdFor({
        principalId: call.principalId,
        callbackUrl: validatedUrl.success,
        name: params.name,
        filters: filters.success,
      });

      const now = yield* Clock.currentTimeMillis;

      const precheck = yield* attempt(() =>
        db.transactionSync(() => {
          purgeExpiredSubscriptions(db, now);

          const existing = first(
            db.sql.exec<{ readonly found: number }>(
              "SELECT 1 AS found FROM event_subscriptions WHERE id = ?",
              subscriptionId,
            ),
          );

          const total =
            first(db.sql.exec<CountRow>("SELECT count(*) AS n FROM event_subscriptions"))?.n ?? 0;

          const cached =
            first(
              db.sql.exec<{ readonly found: number }>(
                `SELECT 1 AS found FROM event_verifications
               WHERE principal_id = ? AND callback_url = ? AND expires_at > ?`,
                call.principalId,
                validatedUrl.success,
                now,
              ),
            ) !== undefined;

          return {
            atLimit:
              existing === undefined && total >= config.queueLimits.maxSubscriptionsPerWorkspace,
            cached,
          };
        }),
      );

      if (precheck.atLimit) {
        return rpcFail(call.id, SUBSCRIPTION_LIMIT_ERROR, "Workspace subscription limit reached");
      }

      if (!precheck.cached) {
        const verified = yield* verifyCallback(
          config,
          { mac, random },
          { subscriptionId, url: validatedUrl.success, secretBytes: secretBytes.success },
        );

        if (Result.isFailure(verified)) {
          return rpcFail(
            call.id,
            CALLBACK_ENDPOINT_ERROR,
            "Callback verification failed",
            verified.failure,
          );
        }
      }

      const storedAt = yield* Clock.currentTimeMillis;

      const saved = yield* attempt(() =>
        upsertSubscription(db, config, {
          id: subscriptionId,
          principalId: call.principalId,
          name: params.name,
          filters: filters.success,
          callbackUrl: validatedUrl.success,
          secret: params.delivery.secret,
          requestedTtl: requestedTtlOf(Option.fromUndefinedOr(params.ttlMs)),
          cursorSeq: cursorSeq.success,
          verifiedNow: !precheck.cached,
          now: storedAt,
        }),
      );

      if (Result.isFailure(saved)) {
        return rpcFail(call.id, saved.failure.code, saved.failure.message);
      }

      yield* scheduleNext.pipe(
        Effect.catch((error) => Effect.logWarning("manual: event alarm schedule failed", error)),
      );

      return rpcOk(call.id, saved.success);
    });

    const handleUnsubscribe = Effect.fn("WebhookEvents.unsubscribe")(function* (
      call: EventRpcCall,
    ) {
      const decoded = Option.flatMap(call.params, Schema.decodeUnknownOption(UnsubscribeParams));

      if (Option.isNone(decoded)) {
        return rpcFail(call.id, -32602, "Invalid params for events/unsubscribe");
      }

      const params = decoded.value;
      const filters = decodeEventFilters(params.name, Option.fromUndefinedOr(params.arguments));

      if (Result.isFailure(filters)) return rpcFail(call.id, -32602, filters.failure);

      const normalizedUrl = Result.try(() => new URL(params.delivery.url).toString());

      if (Result.isFailure(normalizedUrl)) {
        return rpcFail(call.id, -32602, "Invalid delivery URL");
      }

      const subscriptionId = subscriptionIdFor({
        principalId: call.principalId,
        callbackUrl: normalizedUrl.success,
        name: params.name,
        filters: filters.success,
      });

      yield* attempt(() =>
        db.transactionSync(() => {
          const owned = first(
            db.sql.exec<{ readonly found: number }>(
              "SELECT 1 AS found FROM event_subscriptions WHERE id = ? AND principal_id = ?",
              subscriptionId,
              call.principalId,
            ),
          );

          if (owned !== undefined) deleteSubscription(db, subscriptionId);
        }),
      );

      return rpcOk(call.id, {});
    });

    const handle = (call: EventRpcCall) => {
      switch (call.method) {
        case "events/list":
          return Effect.asSome(handleList(call.id, call.params));
        case "events/subscribe":
          return Effect.asSome(handleSubscribe(call));
        case "events/unsubscribe":
          return Effect.asSome(handleUnsubscribe(call));
        default:
          return Effect.succeedNone;
      }
    };

    const deliverOne = Effect.fn("WebhookEvents.deliverOne")(function* (candidate: DueDeliveryRow) {
      const flightKey = `${candidate.subscription_id}:${candidate.event_seq}`;
      const startNow = yield* Clock.currentTimeMillis;

      const prepared = yield* attempt(() => prepareDeliveryAttempt(db, candidate, startNow));

      if (Option.isNone(prepared)) return;

      const job = prepared.value;

      yield* Ref.update(inFlight, (set) => new Set([...set, flightKey]));

      yield* Effect.gen(function* () {
        const signNow = yield* Clock.currentTimeMillis;
        const timestampSeconds = Math.floor(signNow / 1000);

        const signature = yield* signWebhookPayload(mac, {
          eventId: job.eventId,
          timestampSeconds,
          body: job.body,
          secrets: job.secrets,
        }).pipe(Effect.mapError(signingFailed));

        const posted = yield* postWebhook({
          url: job.callbackUrl,
          allowedOrigins: config.allowedOrigins,
          headers: {
            "Content-Type": "application/json",
            "webhook-id": job.eventId,
            "webhook-timestamp": String(timestampSeconds),
            "webhook-signature": signature,
            "X-MCP-Subscription-Id": job.subscriptionId,
          },
          body: job.body,
          timeout: config.deliveryTimeout,
          maxResponseBytes: 0,
          readResponseBody: false,
          fetchImpl: config.fetchImpl,
        }).pipe(
          Effect.map(({ status }) => status),
          Effect.result,
        );

        const settledAt = yield* Clock.currentTimeMillis;

        yield* attempt(() => settleDeliveryAttempt(db, config, candidate, posted, settledAt));
      }).pipe(
        Effect.ensuring(
          Ref.update(inFlight, (set) => {
            const next = new Set(set);

            next.delete(flightKey);

            return next;
          }),
        ),
      );
    });

    const runPass = Effect.fnUntraced(function* () {
      const now = yield* Clock.currentTimeMillis;

      const batch = yield* attempt(() =>
        db.sql
          .exec<DueDeliveryRow>(
            `SELECT d.subscription_id, d.event_seq, d.event_id, d.attempts
           FROM event_deliveries d
           WHERE d.state = 'pending'
             AND d.next_attempt_at <= ?
             AND d.event_seq = (
               SELECT min(d2.event_seq) FROM event_deliveries d2
               WHERE d2.subscription_id = d.subscription_id
                 AND d2.state = 'pending'
             )
             AND NOT EXISTS (
               SELECT 1 FROM event_deliveries d3
               WHERE d3.subscription_id = d.subscription_id
                 AND d3.state = 'delivering'
             )
           ORDER BY d.next_attempt_at ASC, d.event_seq ASC
           LIMIT ?`,
            now,
            DELIVERY_BATCH_SIZE,
          )
          .toArray(),
      );

      if (batch.length === 0) return false;

      yield* Effect.forEach(batch, deliverOne, { concurrency: DELIVERY_CONCURRENCY });

      return true;
    });

    const onAlarm = Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis;
      const activeFlights = yield* Ref.get(inFlight);

      yield* attempt(() =>
        db.transactionSync(() => {
          purgeExpiredSubscriptions(db, startedAt);
          pruneEvents(db, startedAt, config.retention);

          const stuck = db.sql
            .exec<{
              readonly subscription_id: string;
              readonly event_seq: number;
              readonly updated_at: number;
            }>(
              "SELECT subscription_id, event_seq, updated_at FROM event_deliveries WHERE state = 'delivering'",
            )
            .toArray();

          Arr.forEach(stuck, (row) => {
            const key = `${row.subscription_id}:${row.event_seq}`;

            if (!activeFlights.has(key) || row.updated_at <= startedAt - config.staleDeliveryMs) {
              db.sql.exec(
                `UPDATE event_deliveries
                 SET state = 'pending', next_attempt_at = ?, updated_at = ?
                 WHERE subscription_id = ? AND event_seq = ?`,
                startedAt,
                startedAt,
                row.subscription_id,
                row.event_seq,
              );
            }
          });
        }),
      );

      const loop = (pass: number): Effect.Effect<void, AppError> =>
        Effect.gen(function* () {
          if (pass >= MAX_ALARM_PASSES) return;

          const now = yield* Clock.currentTimeMillis;

          if (now - startedAt >= ALARM_BUDGET_MS) return;

          const processed = yield* runPass();

          if (!processed) return;

          yield* loop(pass + 1);
        });

      yield* loop(0);
      yield* scheduleNext;
    }).pipe(Effect.withSpan("WebhookEvents.onAlarm"));

    const purgePrincipal = Effect.fn("WebhookEvents.purgePrincipal")((principalId: string) =>
      attempt(() => db.transactionSync(() => purgePrincipalSubscriptions(db, principalId))),
    );

    return { enabled: true, handle, wake, onAlarm, purgePrincipal };
  });

  static readonly layer = (options: WebhookEventsOptions) =>
    Layer.effect(this, this.make(options)).pipe(Layer.provide(cryptoLayer));
}
