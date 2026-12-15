// The agent host ports. Manual only needs a host to start or resume a thread ("wake" it); images and
// documents travel over Manual's own MCP server, so reading and revising documents never depends on
// a host. The two capabilities are separate services:
// - ThreadWaker: start a thread, send to it, read its state and look for evidence of a delivery.
//   Only the dispatcher (and `manual recover`) use it.
// - ThreadBinder: confirm that a thread an agent names belongs to an allowlisted project, so a
//   document published from that thread can wake it later. Only `manual_publish` uses it.
// T3 (src/t3/host.ts) is the first adapter of both; without a host both are `NoHost`.

import { Context, Effect, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

export type HostThreadState = "idle" | "busy" | "needs_input" | "unknown";

export const HostErrorCode = Schema.Literals([
  "host_unavailable",
  "host_timeout",
  "host_failed",
  "host_invalid_output",
  "host_auth_required",
  "host_permission_denied",
  "host_unsupported",
  "thread_not_sendable",
]);

/**
 * Stable, device-safe failure codes. Raw host output never leaves the server log.
 * `host_auth_required`, `host_permission_denied` and `host_unsupported` wait for an operator
 * (`manual t3-login`, a wider approval, a host update) and never count as failed attempts.
 */
export type HostErrorCode = typeof HostErrorCode.Type;

export class HostError extends Schema.TaggedError<HostError, { readonly brand: unique symbol }>()(
  "HostError",
  {
    code: HostErrorCode,
    /** Safe summary (no host text, no paths). */
    message: Schema.String,
    /** Local diagnostics for the server log only. */
    detail: Schema.optional(Schema.String),
    /** true when a write may have been applied anyway (lost reply, timeout after sending). */
    ambiguous: Schema.Boolean,
  },
) {}

/** What a host returned for a write, stored with the delivery for the operator. */
export type HostReceipt = Schema.Json;

interface HostStatus {
  readonly state: HostThreadState;
  /**
   * Opaque summary of the thread's progress (latest run, counts, updatedAt). Unchanged across a
   * failed send is evidence that the message never arrived.
   */
  readonly fingerprint: Option.Option<string>;
  readonly projectId: Option.Option<string>;
  /** A provider-run subagent: the host refuses messages to it. */
  readonly readOnly: boolean;
  readonly archived: boolean;
}

/** A thread as the host reports it. */
export interface HostThread {
  readonly threadId: string;
  readonly title: string;
  readonly archived: boolean;
  readonly readOnly: boolean;
}

interface StartRequest {
  readonly project: string;
  readonly title: string;
  readonly message: string;
  /** Stable per wake-up (T3 `clientRequestId`): a retry under the same namespace is deduplicated. */
  readonly requestKey: string;
  /** The receipt namespace recorded before the attempt; the host refuses to write under another. */
  readonly namespace: Option.Option<string>;
}

interface SendRequest {
  readonly threadId: string;
  readonly message: string;
  readonly requestKey: string;
  readonly namespace: Option.Option<string>;
}

interface Started {
  readonly threadId: Option.Option<string>;
  readonly projectId: Option.Option<string>;
  readonly receipt: HostReceipt;
}

/** Starting and resuming threads, and the evidence reconciliation needs. */
export interface WakeHost {
  readonly kind: "t3" | "none";
  /** Receipt namespace the next write would use (the current credential); none without a host. */
  readonly namespace: Effect.Effect<Option.Option<string>, HostError>;
  readonly start: (request: StartRequest) => Effect.Effect<Started, HostError>;
  readonly send: (request: SendRequest) => Effect.Effect<HostReceipt, HostError>;
  readonly status: (threadId: string) => Effect.Effect<HostStatus, HostError>;
  /** Whether any item of the thread contains `needle` (newest first, paged). */
  readonly threadContains: (threadId: string, needle: string) => Effect.Effect<boolean, HostError>;
  /** Every thread of `project` whose title contains `needle` (all pages); never a partial list. */
  readonly findThreads: (
    project: string,
    needle: string,
  ) => Effect.Effect<ReadonlyArray<HostThread>, HostError>;
  /** The thread with exactly this id when it belongs to `project`. */
  readonly getThread: (
    project: string,
    threadId: string,
  ) => Effect.Effect<Option.Option<HostThread>, HostError>;
}

/** Confirms a thread an agent names before a document is bound to it. */
export interface BindHost {
  readonly kind: "t3" | "none";
  readonly getThread: WakeHost["getThread"];
}

export class ThreadWaker extends Context.Service<ThreadWaker, WakeHost>()(
  "manual/core/host/ThreadWaker",
) {}

export class ThreadBinder extends Context.Service<ThreadBinder, BindHost>()(
  "manual/core/host/ThreadBinder",
) {}

/**
 * Thread ids accepted from agents: opaque, no whitespace or control characters. T3's MCP-launched
 * ids carry URI-encoded parts (`thread:mcp:client%3A…:0`).
 */
const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9_.:%~-]{0,255}$/u;

export const isThreadId = (value: string): boolean => THREAD_ID.test(value);

/** Thread ids in `project` whose title contains `needle` (crash recovery for a launch). */
export const threadIdsTitled = (host: WakeHost, project: string, needle: string) =>
  Effect.map(host.findThreads(project, needle), (threads) =>
    Arr.map(
      Arr.filter(threads, (thread) => Str.includes(needle)(thread.title)),
      (thread) => thread.threadId,
    ),
  );

const unknownStatus: HostStatus = {
  state: "unknown",
  fingerprint: Option.none(),
  projectId: Option.none(),
  readOnly: false,
  archived: false,
};

/** No host: notes wait in Manual until an MCP client reads them with `manual_annotations`. */
export const NoHost: WakeHost = {
  kind: "none",
  namespace: Effect.succeedNone,
  start: () =>
    Effect.succeed({
      threadId: Option.none(),
      projectId: Option.none(),
      receipt: { host: "none" },
    }),
  send: () => Effect.succeed({ host: "none" }),
  status: () => Effect.succeed(unknownStatus),
  threadContains: () => Effect.succeed(false),
  findThreads: () => Effect.succeed([]),
  getThread: () => Effect.succeedNone,
};
