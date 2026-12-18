// Durable workspace event log, catalog schemas, filter matching, deterministic subscription ids,
// retention pruning and transactional enqueueing. Written inside the same SQLite transaction as
// the change it reports so no event exists for a rolled-back write.

import { Duration, Option, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";

import { first, type SpaceSql, type SqlNull } from "./sql.ts";
import { canonicalJson, newId, sha256 } from "./ids.ts";

export const EventName = Schema.Literals([
  "device.paired",
  "annotation.created",
  "document.updated",
]);

export type EventName = typeof EventName.Type;

export interface EventFilters {
  readonly sessionId?: string;
  readonly documentId?: string;
}

export interface EventRetentionLimits {
  readonly maxRetainedEvents: number;
  readonly retentionMs: number;
}

export interface EventQueueLimits {
  readonly maxSubscriptionsPerWorkspace: number;
  readonly maxPendingPerSubscription: number;
  readonly maxPendingPerWorkspace: number;
}

export const DEFAULT_EVENT_RETENTION: EventRetentionLimits = {
  maxRetainedEvents: 250,
  retentionMs: Duration.toMillis(Duration.days(7)),
};

export const DEFAULT_EVENT_QUEUE_LIMITS: EventQueueLimits = {
  maxSubscriptionsPerWorkspace: 32,
  maxPendingPerSubscription: 100,
  maxPendingPerWorkspace: 500,
};

interface DevicePairedData {
  readonly deviceId: string;
  readonly pairedDeviceCount: number;
}

interface AnnotationCreatedData {
  readonly annotationId: string;
  readonly sessionId: string;
  readonly deviceId: string;
  readonly kind: "page" | "lasso";
  readonly documentId: string | SqlNull;
  readonly revision: number | SqlNull;
  readonly sectionId: string | SqlNull;
  readonly pendingAnnotations: number;
  /** The tablet's review this event reports; absent for a single note and in older events. */
  readonly reviewId?: string;
  /** The review's pages, 1-based and ascending: marked, unreadable and erased; at most 64. */
  readonly changedPages?: ReadonlyArray<number>;
  /** How many pages the review changed, also past the 64 that `changedPages` lists. */
  readonly changedPageCount?: number;
}

/** The most pages an `annotation.created` event lists: the rest are counted only. */
export const CHANGED_PAGES_IN_EVENT = 64;

interface DocumentUpdatedData {
  readonly documentId: string;
  readonly sessionId: string;
  readonly revision: number;
  readonly sectionCount: number;
  readonly resolvedCount: number;
  readonly merged: boolean;
  readonly updatedByCredentialId: string | SqlNull;
}

export type RecordedEvent =
  | {
      readonly name: "device.paired";
      readonly sessionId: Option.Option<string>;
      readonly documentId: Option.Option<string>;
      readonly data: DevicePairedData;
    }
  | {
      readonly name: "annotation.created";
      readonly sessionId: Option.Option<string>;
      readonly documentId: Option.Option<string>;
      readonly data: AnnotationCreatedData;
    }
  | {
      readonly name: "document.updated";
      readonly sessionId: Option.Option<string>;
      readonly documentId: Option.Option<string>;
      readonly data: DocumentUpdatedData;
    };

export type EventRow = {
  readonly seq: number;
  readonly id: string;
  readonly name: EventName;
  readonly session_id: string | SqlNull;
  readonly document_id: string | SqlNull;
  readonly data_json: string;
  readonly created_at: number;
};

const SESSION_DOCUMENT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    sessionId: {
      type: "string",
      minLength: 1,
      description: "Only deliver events for this session.",
    },
    documentId: {
      type: "string",
      minLength: 1,
      description: "Only deliver events targeting this document.",
    },
  },
  additionalProperties: false,
} as const;

export const EVENT_DEFINITIONS = [
  {
    name: "device.paired",
    description: "A Supernote device paired with this workspace.",
    delivery: ["webhook"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        deviceId: {
          type: "string",
          description: "Credential id of the newly paired device.",
        },
        pairedDeviceCount: {
          type: "integer",
          minimum: 1,
          description: "Total active paired devices in this workspace.",
        },
      },
      required: ["deviceId", "pairedDeviceCount"],
      additionalProperties: false,
    },
  },
  {
    name: "annotation.created",
    description:
      "A handwritten note or annotation was stored durably from a Supernote device. Call manual_annotations to read its content and image.",
    delivery: ["webhook"],
    inputSchema: SESSION_DOCUMENT_INPUT_SCHEMA,
    payloadSchema: {
      type: "object",
      properties: {
        annotationId: { type: "string" },
        sessionId: { type: "string" },
        deviceId: { type: "string" },
        kind: { type: "string", enum: ["page", "lasso"] },
        documentId: { type: ["string", "null"] },
        revision: { type: ["integer", "null"], minimum: 1 },
        sectionId: { type: ["string", "null"] },
        pendingAnnotations: { type: "integer", minimum: 0 },
        reviewId: {
          type: "string",
          description: "The tablet review this event reports (rvw_…); absent for a single note.",
        },
        changedPages: {
          type: "array",
          items: { type: "integer", minimum: 1 },
          maxItems: CHANGED_PAGES_IN_EVENT,
          description:
            "The review's pages, 1-based and ascending: marked, left out as unreadable, and erased.",
        },
        changedPageCount: {
          type: "integer",
          minimum: 0,
          description:
            "How many pages the review changed; more than changedPages lists when over 64.",
        },
      },
      required: [
        "annotationId",
        "sessionId",
        "deviceId",
        "kind",
        "documentId",
        "revision",
        "sectionId",
        "pendingAnnotations",
      ],
      additionalProperties: false,
    },
  },
  {
    name: "document.updated",
    description:
      "A document was published or updated to a new revision. Check updatedByCredentialId against your own credential to avoid update loops, and call manual_list to read the document.",
    delivery: ["webhook"],
    inputSchema: SESSION_DOCUMENT_INPUT_SCHEMA,
    payloadSchema: {
      type: "object",
      properties: {
        documentId: { type: "string" },
        sessionId: { type: "string" },
        revision: { type: "integer", minimum: 1 },
        sectionCount: { type: "integer", minimum: 0 },
        resolvedCount: { type: "integer", minimum: 0 },
        merged: { type: "boolean" },
        updatedByCredentialId: { type: ["string", "null"] },
      },
      required: [
        "documentId",
        "sessionId",
        "revision",
        "sectionCount",
        "resolvedCount",
        "merged",
        "updatedByCredentialId",
      ],
      additionalProperties: false,
    },
  },
] as const;

const JsonObject = Schema.Record(Schema.String, Schema.Json);

const NonEmptyText = Schema.NonEmptyString;

const CURSOR_PATTERN = /^c_(\d{1,15})$/u;

export const formatCursor = (seq: number): string => `c_${seq}`;

export const parseCursor = (raw: string): Option.Option<number> => {
  const match = CURSOR_PATTERN.exec(raw);

  if (match === null) return Option.none();

  const parsed = Number(match[1]);

  return Number.isSafeInteger(parsed) && parsed >= 0 ? Option.some(parsed) : Option.none();
};

const optionalFilterText = (
  record: Readonly<Record<string, Schema.Json>>,
  key: "sessionId" | "documentId",
): Result.Result<Option.Option<string>, string> => {
  if (!Rec.has(record, key)) return Result.succeed(Option.none());

  const value = record[key];

  if (value === undefined) return Result.succeed(Option.none());

  const decoded = Schema.decodeUnknownOption(NonEmptyText)(value);

  return Option.isSome(decoded)
    ? Result.succeed(Option.some(decoded.value))
    : Result.fail(`${key} must be a non-empty string`);
};

const buildFilters = (
  sessionId: Option.Option<string>,
  documentId: Option.Option<string>,
): EventFilters => {
  if (Option.isSome(sessionId) && Option.isSome(documentId)) {
    return { sessionId: sessionId.value, documentId: documentId.value };
  }

  if (Option.isSome(sessionId)) return { sessionId: sessionId.value };

  if (Option.isSome(documentId)) return { documentId: documentId.value };

  return {};
};

/** Validates subscription arguments against the event's `inputSchema` (`additionalProperties: false`). */
export const decodeEventFilters = (
  name: EventName,
  raw: Option.Option<Schema.Json>,
): Result.Result<EventFilters, string> => {
  if (Option.isNone(raw)) return Result.succeed({});

  const record = Schema.decodeUnknownOption(JsonObject)(raw.value);

  if (Option.isNone(record) || Arr.isArray(raw.value)) {
    return Result.fail("arguments must be a JSON object");
  }

  const keys = Rec.keys(record.value);

  if (name === "device.paired") {
    return keys.length === 0
      ? Result.succeed({})
      : Result.fail(`device.paired accepts no filter arguments (got ${Arr.join(keys, ", ")})`);
  }

  const unknownKey = Arr.findFirst(keys, (key) => key !== "sessionId" && key !== "documentId");

  if (Option.isSome(unknownKey)) {
    return Result.fail(`Unknown filter argument: ${unknownKey.value}`);
  }

  const sessionId = optionalFilterText(record.value, "sessionId");

  if (Result.isFailure(sessionId)) return Result.fail(sessionId.failure);

  const documentId = optionalFilterText(record.value, "documentId");

  if (Result.isFailure(documentId)) return Result.fail(documentId.failure);

  return Result.succeed(buildFilters(sessionId.success, documentId.success));
};

export const matchesEventFilters = (
  filters: EventFilters,
  event: {
    readonly sessionId: Option.Option<string>;
    readonly documentId: Option.Option<string>;
  },
): boolean => {
  if (filters.sessionId !== undefined && !Option.contains(event.sessionId, filters.sessionId)) {
    return false;
  }

  if (filters.documentId !== undefined && !Option.contains(event.documentId, filters.documentId)) {
    return false;
  }

  return true;
};

/** Deterministic subscription id over principal, callback URL, event name and canonical arguments. */
export const subscriptionIdFor = (parts: {
  readonly principalId: string;
  readonly callbackUrl: string;
  readonly name: EventName;
  readonly filters: EventFilters;
}): string => {
  const digest = sha256(
    canonicalJson([parts.principalId, parts.callbackUrl, parts.name, parts.filters]),
  );

  return `sub_${Str.slice(0, 24)(digest)}`;
};

type SeqRow = {
  readonly seq: number | SqlNull;
};

type CountRow = {
  readonly n: number;
};

type SubscriptionMatchRow = {
  readonly id: string;
  readonly arguments_json: string;
};

/** Reads the highest event seq ever pruned by retention, or 0 if nothing was pruned. */
export const prunedThroughSeq = (db: SpaceSql): number =>
  first(
    db.sql.exec<{ readonly pruned_through_seq: number }>(
      "SELECT pruned_through_seq FROM event_state WHERE one = 1",
    ),
  )?.pruned_through_seq ?? 0;

/** Reads the highest event seq currently stored or previously pruned. */
export const latestEventSeq = (db: SpaceSql): number => {
  const latest = first(db.sql.exec<SeqRow>("SELECT max(seq) AS seq FROM events"))?.seq;

  return Math.max(latest ?? 0, prunedThroughSeq(db));
};

/** Deletes events past retention (by age or count) and advances `pruned_through_seq`. */
export const pruneEvents = (
  db: SpaceSql,
  now: number,
  limits: EventRetentionLimits = DEFAULT_EVENT_RETENTION,
): void => {
  const ageCutoff =
    first(
      db.sql.exec<SeqRow>(
        "SELECT max(seq) AS seq FROM events WHERE created_at < ?",
        now - limits.retentionMs,
      ),
    )?.seq ?? 0;

  const countCutoff =
    first(
      db.sql.exec<SeqRow>(
        "SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET ?",
        limits.maxRetainedEvents,
      ),
    )?.seq ?? 0;

  const cutoff = Math.max(ageCutoff, countCutoff);

  if (cutoff <= 0) return;

  db.sql.exec("DELETE FROM events WHERE seq <= ?", cutoff);
  db.sql.exec(
    "UPDATE event_state SET pruned_through_seq = max(pruned_through_seq, ?) WHERE one = 1",
    cutoff,
  );
  db.sql.exec(
    "DELETE FROM event_deliveries WHERE state IN ('delivered', 'failed') AND event_seq <= ?",
    cutoff,
  );
};

/** Removes expired subscriptions (and their secrets), expired previous secrets and stale verifications. */
export const purgeExpiredSubscriptions = (db: SpaceSql, now: number): void => {
  db.sql.exec(
    `DELETE FROM event_deliveries
     WHERE subscription_id IN (
       SELECT id FROM event_subscriptions WHERE expires_at IS NOT NULL AND expires_at <= ?
     )`,
    now,
  );
  db.sql.exec(
    "DELETE FROM event_subscriptions WHERE expires_at IS NOT NULL AND expires_at <= ?",
    now,
  );
  db.sql.exec(
    `UPDATE event_subscriptions
     SET previous_secret = NULL, previous_secret_until = NULL
     WHERE previous_secret_until IS NOT NULL AND previous_secret_until < ?`,
    now,
  );
  db.sql.exec("DELETE FROM event_verifications WHERE expires_at <= ?", now);
};

/** Removes all subscriptions, queued deliveries and cached verifications of a revoked principal. */
export const purgePrincipalSubscriptions = (db: SpaceSql, principalId: string): void => {
  db.sql.exec(
    `DELETE FROM event_deliveries
     WHERE subscription_id IN (SELECT id FROM event_subscriptions WHERE principal_id = ?)`,
    principalId,
  );
  db.sql.exec("DELETE FROM event_subscriptions WHERE principal_id = ?", principalId);
  db.sql.exec("DELETE FROM event_verifications WHERE principal_id = ?", principalId);
};

const FiltersStored = Schema.Struct({
  sessionId: Schema.optionalKey(Schema.String),
  documentId: Schema.optionalKey(Schema.String),
});

const parseStoredFilters = (json: string): EventFilters =>
  Option.getOrElse(Schema.decodeOption(Schema.fromJsonString(FiltersStored))(json), () => ({}));

const pendingCount = (db: SpaceSql, subscriptionId: Option.Option<string>): number =>
  Option.match(subscriptionId, {
    onNone: () =>
      first(
        db.sql.exec<CountRow>(
          "SELECT count(*) AS n FROM event_deliveries WHERE state IN ('pending', 'delivering')",
        ),
      )?.n ?? 0,
    onSome: (id) =>
      first(
        db.sql.exec<CountRow>(
          "SELECT count(*) AS n FROM event_deliveries WHERE subscription_id = ? AND state IN ('pending', 'delivering')",
          id,
        ),
      )?.n ?? 0,
  });

/**
 * Failures that sending again would repeat. Every other failed delivery (retries spent, a queue
 * cap) is one a replay can mend, so no cursor moves past it.
 */
const LASTING_FAILURES: ReadonlyArray<string> = [
  "payload_too_large",
  "invalid_event_data",
  "event_pruned",
];

const isTerminalFailure = (status: number | SqlNull, error: string | SqlNull): boolean =>
  status === 410 || status === 413 || (error !== null && Arr.contains(LASTING_FAILURES, error));

/** The SQL condition of a delivery its subscriber has not received and still can. */
export const UNDELIVERED = `(state IN ('pending', 'delivering') OR (state = 'failed' AND coalesce(last_status, 0) NOT IN (410, 413) AND coalesce(last_error, '') NOT IN (${Arr.join(
  Arr.map(LASTING_FAILURES, (failure) => `'${failure}'`),
  ", ",
)})))`;

const hasRoom = (db: SpaceSql, subscriptionId: string, limits: EventQueueLimits): boolean =>
  pendingCount(db, Option.none()) < limits.maxPendingPerWorkspace &&
  pendingCount(db, Option.some(subscriptionId)) < limits.maxPendingPerSubscription;

interface DeliveryEntry {
  readonly subscriptionId: string;
  readonly eventSeq: number;
  readonly eventId: string;
  readonly now: number;
}

/** A delivery the queue had no room for: failed, so the cursor stays before it and replay resends it. */
const recordDropped = (db: SpaceSql, entry: DeliveryEntry): void => {
  db.sql.exec(
    `INSERT OR IGNORE INTO event_deliveries
       (subscription_id, event_seq, event_id, state, attempts, next_attempt_at, last_error, created_at, updated_at)
     VALUES (?, ?, ?, 'failed', 0, ?, 'queue_full', ?, ?)`,
    entry.subscriptionId,
    entry.eventSeq,
    entry.eventId,
    entry.now,
    entry.now,
    entry.now,
  );
};

/**
 * Enqueues one event for one subscription if within workspace and per-subscription queue caps.
 * Without room it records the delivery as failed (`queue_full`) and answers false.
 */
const enqueueDeliveryIfRoom = (
  db: SpaceSql,
  entry: DeliveryEntry,
  limits: EventQueueLimits = DEFAULT_EVENT_QUEUE_LIMITS,
): boolean => {
  if (!hasRoom(db, entry.subscriptionId, limits)) {
    recordDropped(db, entry);

    return false;
  }

  const inserted = db.sql.exec(
    `INSERT OR IGNORE INTO event_deliveries
       (subscription_id, event_seq, event_id, state, attempts, next_attempt_at, created_at, updated_at)
     VALUES (?, ?, ?, 'pending', 0, ?, ?, ?)`,
    entry.subscriptionId,
    entry.eventSeq,
    entry.eventId,
    entry.now,
    entry.now,
    entry.now,
  );

  return inserted.rowsWritten > 0;
};

/**
 * Queues one event again for a replay: a new or retryable failed delivery is sent (again), while
 * one delivered, still queued, or terminally failed (410, 413, lasting failures) is left alone.
 * "full" when a cap refused it: it stays failed for a later replay.
 */
export const requeueDelivery = (
  db: SpaceSql,
  entry: DeliveryEntry,
  limits: EventQueueLimits = DEFAULT_EVENT_QUEUE_LIMITS,
): "queued" | "kept" | "full" => {
  const existing = first(
    db.sql.exec<{
      readonly state: string;
      readonly last_status: number | SqlNull;
      readonly last_error: string | SqlNull;
    }>(
      "SELECT state, last_status, last_error FROM event_deliveries WHERE subscription_id = ? AND event_seq = ?",
      entry.subscriptionId,
      entry.eventSeq,
    ),
  );

  if (
    existing !== undefined &&
    (existing.state !== "failed" || isTerminalFailure(existing.last_status, existing.last_error))
  ) {
    return "kept";
  }

  if (existing === undefined) {
    return enqueueDeliveryIfRoom(db, entry, limits) ? "queued" : "full";
  }

  if (!hasRoom(db, entry.subscriptionId, limits)) return "full";

  db.sql.exec(
    `UPDATE event_deliveries
     SET state = 'pending', attempts = 0, next_attempt_at = ?, last_status = NULL, last_error = NULL, updated_at = ?
     WHERE subscription_id = ? AND event_seq = ?`,
    entry.now,
    entry.now,
    entry.subscriptionId,
    entry.eventSeq,
  );

  return "queued";
};

export interface RecordEventOptions {
  readonly retention?: EventRetentionLimits;
  readonly limits?: EventQueueLimits;
}

/**
 * Records a workspace event inside the caller's SQLite transaction and enqueues deliveries for
 * every active, matching subscription whose credential is not revoked. Never throws on queue caps.
 */
export const recordEvent = (
  db: SpaceSql,
  now: number,
  entry: RecordedEvent,
  options: RecordEventOptions = {},
): void => {
  const retention = options.retention ?? DEFAULT_EVENT_RETENTION;
  const limits = options.limits ?? DEFAULT_EVENT_QUEUE_LIMITS;
  purgeExpiredSubscriptions(db, now);

  const eventId = newId("evt");

  db.sql.exec(
    `INSERT INTO events (id, name, session_id, document_id, data_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    eventId,
    entry.name,
    Option.getOrNull(entry.sessionId),
    Option.getOrNull(entry.documentId),
    canonicalJson(entry.data),
    now,
  );

  const inserted = first(
    db.sql.exec<{ readonly seq: number }>("SELECT seq FROM events WHERE id = ?", eventId),
  );

  if (inserted === undefined) return;

  const active = db.sql
    .exec<SubscriptionMatchRow>(
      `SELECT s.id, s.arguments_json
     FROM event_subscriptions s
     WHERE s.name = ?
       AND (s.expires_at IS NULL OR s.expires_at > ?)
       AND (
         EXISTS (SELECT 1 FROM credentials c WHERE c.id = s.principal_id AND c.revoked_at IS NULL)
         OR EXISTS (SELECT 1 FROM oauth_grants g WHERE g.id = s.principal_id AND g.revoked_at IS NULL)
       )
     ORDER BY s.created_at, s.id`,
      entry.name,
      now,
    )
    .toArray();

  Arr.forEach(active, (sub) => {
    const filters = parseStoredFilters(sub.arguments_json);

    if (
      !matchesEventFilters(filters, { sessionId: entry.sessionId, documentId: entry.documentId })
    ) {
      return;
    }

    enqueueDeliveryIfRoom(
      db,
      { subscriptionId: sub.id, eventSeq: inserted.seq, eventId, now },
      limits,
    );
  });

  pruneEvents(db, now, retention);
};
