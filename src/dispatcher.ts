import { Effect, Result } from "effect";
import type { AgentHost, HostError } from "./agentHost.ts";
import type { DeliveryRow, Store } from "./store.ts";

const MAX_ATTEMPTS = 10;
const MAX_BACKOFF_MS = 5 * 60_000;

export const deliveryMarker = (id: string) => `manual-delivery: ${id}`;

export const startMessage = (sessionId: string, projectLabel: string, deliveryId: string) =>
  [
    "New handwritten visual prompt from the Supernote Nomad (via Manual).",
    `manual-session: ${sessionId}`,
    `Project: ${projectLabel}`,
    "",
    "Use the `manual` skill. Call the `manual_annotations` MCP tool with",
    `{"sessionId": "${sessionId}"} to see the drawing(s), their position and page context.`,
    "Do what they ask, then publish the result for the Nomad with `manual_publish`.",
    "",
    deliveryMarker(deliveryId),
  ].join("\n");

export const sendMessage = (sessionId: string, deliveryId: string) =>
  [
    "New handwritten notes arrived from the Supernote Nomad (via Manual).",
    `manual-session: ${sessionId}`,
    "",
    "Use the `manual` skill. Call `manual_annotations` with",
    `{"sessionId": "${sessionId}"}, address the notes, and update the document with`,
    "`manual_update` (pass `resolves` with the annotation ids you addressed).",
    "",
    deliveryMarker(deliveryId),
  ].join("\n");

export interface DispatcherOptions {
  readonly intervalMs: number;
  /** A `dispatching` row older than this is assumed interrupted and gets reconciled. */
  readonly staleDispatchMs: number;
}

export const makeDispatcher = (store: Store, host: AgentHost, opts: DispatcherOptions) => {
  const backoff = (attempts: number) => Math.min(MAX_BACKOFF_MS, Math.max(1_000, opts.intervalMs) * 2 ** attempts);
  const hostFailure = (d: DeliveryRow, e: HostError) => {
    if (e.ambiguous) {
      // Unknown outcome: keep `dispatching`; reconciliation checks the marker before any retry.
      store.setDelivery(d.id, "dispatching", { reason: e.message });
    } else if (d.attempts + 1 >= MAX_ATTEMPTS) {
      store.setDelivery(d.id, "failed", { reason: e.message });
    } else {
      store.setDelivery(d.id, "held", { reason: `host_error: ${e.message}`, nextAt: Date.now() + backoff(d.attempts) });
    }
  };

  /** After a crash or timeout: was the message delivered anyway? */
  const reconcile = (d: DeliveryRow, project: string, sessionId: string, threadId: string | null) =>
    Effect.gen(function* () {
      if (d.kind === "send" && threadId) {
        const status = yield* host.status(threadId);
        if (status.recentUserTexts.some((t) => t.includes(deliveryMarker(d.id)))) {
          store.markSent(d, null, { recovered: true });
          return true;
        }
      } else if (d.kind === "start") {
        const found = yield* host.findThreadByTitle(project, `[${sessionId}]`);
        if (found) {
          store.markSent(d, found, { recovered: true });
          return true;
        }
      }
      return false;
    });

  const processOne = (d: DeliveryRow) =>
    Effect.gen(function* () {
      const session = store.getSessionRow(d.session_id);
      const project = session ? store.project(session.project_key) : undefined;
      if (!session || !project) {
        store.setDelivery(d.id, "failed", { reason: "project_not_configured" });
        return;
      }
      if (host.kind === "none") {
        store.markSent(d, null, { host: "none" });
        return;
      }
      if (d.state === "dispatching") {
        const done = yield* Effect.result(reconcile(d, project.t3Project, session.id, session.thread_id));
        if (Result.isFailure(done)) {
          store.setDelivery(d.id, "dispatching", { reason: `reconcile_failed: ${done.failure.message}` });
          return;
        }
        if (done.success) return;
      }
      const threadId = session.thread_id;
      if (d.kind === "send" && threadId) {
        const status = yield* Effect.result(host.status(threadId));
        if (Result.isFailure(status)) {
          hostFailure(d, status.failure);
          return;
        }
        store.recordAgentState(session.id, status.success.state);
        if (status.success.state === "needs_input") {
          // Never answer a pending question or approval on the user's behalf: hold and re-check later.
          store.setDelivery(d.id, "held", { reason: "needs_input", nextAt: Date.now() + Math.max(5_000, opts.intervalMs) });
          return;
        }
      }
      store.setDelivery(d.id, "dispatching", { attempt: true });
      if (d.kind === "start" || !threadId) {
        const r = yield* Effect.result(
          host.start({ project: project.t3Project, title: session.title, message: startMessage(session.id, project.label, d.id) }),
        );
        if (Result.isFailure(r)) return hostFailure(d, r.failure);
        store.markSent(d, r.success.threadId, r.success.raw);
        store.recordAgentState(session.id, "busy");
      } else {
        const r = yield* Effect.result(host.send({ threadId, message: sendMessage(session.id, d.id) }));
        if (Result.isFailure(r)) return hostFailure(d, r.failure);
        store.markSent(d, null, r.success.raw);
      }
    });

  let running: Promise<void> | null = null;
  let again = false;

  /** Processes every due delivery once. Calls made while running coalesce into one more pass. */
  const runOnce = (options: { staleDispatchMs?: number } = {}): Promise<void> => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        const due = store.dueDeliveries(Date.now(), options.staleDispatchMs ?? opts.staleDispatchMs);
        for (const d of due) await Effect.runPromise(processOne(d));
      } while (again);
    })().finally(() => {
      running = null;
    });
    return running;
  };

  let timer: NodeJS.Timeout | null = null;
  return {
    runOnce,
    kick: () => {
      if (opts.intervalMs > 0) void runOnce().catch((e) => console.error("dispatch failed", e));
    },
    start: () => {
      // On boot every `dispatching` row is from a previous process: reconcile immediately.
      void runOnce({ staleDispatchMs: 0 }).catch((e) => console.error("dispatch failed", e));
      if (opts.intervalMs > 0) {
        timer = setInterval(() => void runOnce().catch((e) => console.error("dispatch failed", e)), opts.intervalMs);
        timer.unref();
      }
    },
    stop: async () => {
      if (timer) clearInterval(timer);
      timer = null;
      if (running) await running;
    },
  };
};

export type Dispatcher = ReturnType<typeof makeDispatcher>;
