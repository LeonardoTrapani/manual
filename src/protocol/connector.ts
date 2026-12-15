// The connector protocol: how a machine next to an agent host (apps/connector) works the queue of one
// Manual Cloud space over outbound HTTPS. Both ends decode every message with these schemas.
//
// What crosses it is fixed here: opaque ids, counts and codes. No note, image or text goes down, and
// no thread id, host project, host answer or path goes up. See docs/CONNECTOR.md.

import { Schema } from "effect";

import { ProjectKey } from "./device.ts";

export const CONNECTOR_PATH = "/v1/connector/";

/** Who sends a request, beyond the credential: one installation, in its latest start. */
export const INSTALLATION_HEADER = "manual-installation";

export const FENCE_HEADER = "manual-fence";

/** An id as `newId` makes it. The connector puts them in a message, so nothing else passes. */
const idOf = (prefix: string) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^${prefix}_[\\w-]{12}$`, "u")));

export const DeliveryId = idOf("dlv");

export const SessionId = idOf("ses");

export const InstallationId = idOf("ins");

/** Random, and replaced at every start of an installation. */
export const Fence = idOf("fen");

export const ConnectorToken = Schema.String.check(
  Schema.isPattern(/^mnl_con_[\w-]{43}\.[0-9A-HJKMNP-TV-Z]{6}$/u),
);

/** Refusals of a permit that no repetition changes: what they mean is the connector's to act on. */
export const DELIVERY_SETTLED = "delivery_settled";

export const SESSION_OWNED_ELSEWHERE = "session_owned_elsewhere";

export const SESSION_LAUNCH_BLOCKED = "session_launch_blocked";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const PAGE_LIMIT = 100;

export const Claim = Schema.Struct({
  installation: InstallationId,
  /** The fence of the previous start; absent the first time. */
  previous: Schema.optionalKey(Fence),
  next: Fence,
});

export const Claimed = Schema.Struct({
  space: Schema.String,
  projects: Schema.Array(Schema.Struct({ key: ProjectKey })),
});

/** Whose thread a session may already have: nobody's, the asking installation's, another's. */
const Owner = Schema.Literals(["none", "you", "other"]);

/** An open wake-up: it stays in the queue until its end is reported. */
export const QueuedWake = Schema.Struct({
  id: DeliveryId,
  sessionId: SessionId,
  projectKey: ProjectKey,
  unread: Count,
  owner: Owner,
  /** The session's owner reported a thread for it. */
  linked: Schema.Boolean,
});

export type QueuedWake = typeof QueuedWake.Type;

/** One page of the queue, oldest first. `next` is absent on the last one. */
export const QueuePage = Schema.Struct({
  deliveries: Schema.Array(QueuedWake),
  next: Schema.optionalKey(Count),
});

export const PermitRequest = Schema.Struct({
  /** Re-sends a write whose outcome is unknown. */
  replay: Schema.Boolean,
});

export const Permitted = Schema.Struct({ unread: Count });

/** Why a wake-up is where it is: the device's own vocabulary (docs/PROTOCOL.md). */
const ReportReason = Schema.Literals([
  "needs_input",
  "agent_busy",
  "status_unknown",
  "host_unavailable",
  "host_timeout",
  "host_failed",
  "host_invalid_output",
  "host_auth_required",
  "host_permission_denied",
  "host_unsupported",
  "thread_not_sendable",
  "delivery_unconfirmed",
  "reconcile_pending",
  "project_not_configured",
  "thread_already_bound",
  "already_read",
]);

export const Report = Schema.Struct({
  state: Schema.Literals(["held", "sent", "failed"]),
  reason: Schema.optionalKey(ReportReason),
  /** A write may have reached the host without a confirmed result. */
  unconfirmed: Schema.Boolean,
  /** The session has a thread, and which one stays with the connector. */
  linked: Schema.Boolean,
  /** An unidentified thread may exist: no launch for this session until it is recovered. */
  launchBlocked: Schema.Boolean,
});

export type Report = typeof Report.Type;

/** A session as `recover` needs it. */
export const ConnectorSession = Schema.Struct({
  id: SessionId,
  projectKey: ProjectKey,
  unread: Count,
  owner: Owner,
  launchBlocked: Schema.Boolean,
  /** Every wake-up it ever had: the marker of one proves which thread is its own. */
  deliveries: Schema.Array(DeliveryId),
});

export type ConnectorSession = typeof ConnectorSession.Type;

export const RecoverRequest = Schema.Struct({ linked: Schema.Boolean });

export const Recovered = Schema.Struct({ wakeScheduled: Schema.Boolean });

export const Accepted = Schema.Struct({ ok: Schema.Literal(true) });
