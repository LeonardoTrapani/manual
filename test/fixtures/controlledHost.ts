import { Effect } from "effect";
import {
  HostError,
  type AgentHost,
  type HostThread,
  type HostThreadState,
} from "../../src/t3/host.ts";

export class Deferred<T> {
  readonly promise: Promise<T>;
  resolve!: (v: T) => void;
  constructor() {
    this.promise = new Promise<T>((r) => (this.resolve = r));
  }
}

/** What a paused call does once released. */
export interface Outcome {
  /** Apply the call's effect on the host (thread created / message stored). Default true. */
  readonly apply?: boolean;
  /** Then fail with this error (e.g. ambiguous after applying). */
  readonly fail?: HostError;
}

interface Thread {
  project: string;
  title: string;
  state: HostThreadState;
  texts: string[];
  /** Bumped on every message: drives the progress fingerprint. */
  version: number;
}

/** Project id the harness configures for "locus" (test/helpers.ts PROJECTS). */
export const LOCUS = "proj-locus";

/**
 * In-process AgentHost whose start/send calls can be paused at a gate, so tests
 * can interleave agent reads and device uploads with a wake-up in flight
 * deterministically (no timers, no network). Writes dedupe like T3 receipts:
 * the same requestKey under the same namespace returns the first result.
 */
export const makeControlledHost = () => {
  const threads = new Map<string, Thread>();

  const calls: {
    op: "start" | "send" | "status" | "list";
    threadId?: string;
    message?: string;
    namespace?: string | null;
  }[] = [];

  const receipts = new Map<
    string,
    { threadId: string | null; projectId: string | null; raw: unknown }
  >();

  let namespace = "ns-1";

  const gates: Partial<
    Record<"start" | "send", { reached: Deferred<void>; release: Deferred<Outcome> }>
  > = {};

  let statusFailure: HostError | null = null;
  let next = 0;

  const gate = (op: "start" | "send"): Promise<Outcome> => {
    const g = gates[op];

    if (!g) return Promise.resolve({});
    delete gates[op];
    g.reached.resolve();

    return g.release.promise;
  };

  const wrongNamespace = (ns: string | null) =>
    ns !== namespace
      ? Effect.fail(
          HostError.make({
            code: "host_auth_required",
            message: "credential changed",
            ambiguous: false,
          }),
        )
      : null;

  const host: AgentHost = {
    kind: "t3",
    namespace: () => Effect.sync(() => namespace),
    start: ({ project, title, message, requestKey, namespace: ns }) =>
      Effect.flatMap(
        Effect.promise(() => gate("start")),
        (o) => {
          calls.push({ op: "start", message, namespace: ns });
          const refused = wrongNamespace(ns);

          if (refused) return refused;
          const key = `${ns}|start|${requestKey}`;
          let result = receipts.get(key);

          if (!result && o.apply !== false) {
            const threadId = `ct-${++next}`;
            threads.set(threadId, { project, title, state: "busy", texts: [message], version: 1 });
            result = { threadId, projectId: project, raw: { threadId, projectId: project } };
            receipts.set(key, result);
          }

          if (o.fail) return Effect.fail(o.fail);

          return result
            ? Effect.succeed(result)
            : Effect.succeed({ threadId: `ct-${++next}`, projectId: project, raw: null });
        },
      ),
    send: ({ threadId, message, requestKey, namespace: ns }) =>
      Effect.flatMap(
        Effect.promise(() => gate("send")),
        (o) => {
          calls.push({ op: "send", threadId, message, namespace: ns });
          const refused = wrongNamespace(ns);

          if (refused) return refused;
          const t = threads.get(threadId);

          if (!t)
            return Effect.fail(
              HostError.make({
                code: "thread_not_sendable",
                message: "thread_not_found",
                ambiguous: false,
              }),
            );
          const key = `${ns}|send|${requestKey}`;
          let result = receipts.get(key);

          if (!result && o.apply !== false) {
            t.texts.push(message);
            t.version++;
            t.state = "busy";
            result = { threadId, projectId: t.project, raw: { threadId, delivery: "started" } };
            receipts.set(key, result);
          }

          if (o.fail) return Effect.fail(o.fail);

          return Effect.succeed({ raw: result?.raw ?? { threadId, delivery: "started" } });
        },
      ),
    status: (threadId) =>
      Effect.suspend(() => {
        calls.push({ op: "status", threadId });

        if (statusFailure) return Effect.fail(statusFailure);
        const t = threads.get(threadId);

        if (!t)
          return Effect.fail(
            HostError.make({
              code: "thread_not_sendable",
              message: "thread_not_found",
              ambiguous: false,
            }),
          );

        return Effect.succeed({
          state: t.state,
          fingerprint: `v${t.version}`,
          projectId: t.project,
          readOnly: false,
          archived: false,
        });
      }),
    threadContains: (threadId, needle) =>
      Effect.sync(() => (threads.get(threadId)?.texts ?? []).some((text) => text.includes(needle))),
    findThreads: (project, needle) =>
      Effect.sync(() => {
        calls.push({ op: "list" });

        return [...threads.entries()]
          .filter(([, t]) => t.project === project && t.title.includes(needle))
          .map(([threadId, t]): HostThread => ({
            threadId,
            title: t.title,
            archived: false,
            readOnly: false,
          }));
      }),
    getThread: (project, threadId) =>
      Effect.sync(() => {
        const t = threads.get(threadId);

        return t && t.project === project
          ? { threadId, title: t.title, archived: false, readOnly: false }
          : null;
      }),
  };

  return {
    host,
    threads,
    calls,
    count: (op: "start" | "send") => calls.filter((c) => c.op === op).length,
    /** The next `op` call stops at a gate: await `reached`, then `release.resolve(outcome)`. */
    pause: (op: "start" | "send") => {
      const g = { reached: new Deferred<void>(), release: new Deferred<Outcome>() };
      gates[op] = g;

      return g;
    },
    setState: (threadId: string, state: HostThreadState) => {
      threads.get(threadId)!.state = state;
    },
    /** Moves a thread on without a Manual message (the user typed in T3). */
    touch: (threadId: string) => {
      threads.get(threadId)!.version++;
    },
    addThread: (
      threadId: string,
      project: string,
      title: string,
      state: HostThreadState = "idle",
    ) => {
      threads.set(threadId, { project, title, state, texts: [], version: 1 });
    },
    failStatus: (e: HostError | null) => {
      statusFailure = e;
    },
    /** A new sign-in: earlier requestKeys are unknown under the new namespace. */
    setNamespace: (ns: string) => {
      namespace = ns;
    },
    texts: (threadId: string) => threads.get(threadId)?.texts ?? [],
  };
};

export type ControlledHost = ReturnType<typeof makeControlledHost>;
