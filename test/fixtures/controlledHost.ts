import { Effect } from "effect";
import { HostError, type AgentHost, type HostThread, type HostThreadState } from "../../src/agentHost.ts";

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
  /** For send: report the message as taken for an answer. */
  readonly answered?: boolean;
}

interface Thread {
  project: string;
  title: string;
  state: HostThreadState;
  texts: string[];
  /** Bumped on every message: drives the progress fingerprint. */
  version: number;
}

/**
 * In-process AgentHost whose start/send calls can be paused at a gate, so tests
 * can interleave agent reads and device uploads with a wake-up in flight
 * deterministically (no timers, no subprocesses).
 */
export const makeControlledHost = () => {
  const threads = new Map<string, Thread>();
  const calls: { op: "start" | "send" | "status" | "list"; threadId?: string; message?: string }[] = [];
  const gates: Partial<Record<"start" | "send", { reached: Deferred<void>; release: Deferred<Outcome> }>> = {};
  let statusFailure: HostError | null = null;
  let next = 0;

  const gate = (op: "start" | "send"): Promise<Outcome> => {
    const g = gates[op];
    if (!g) return Promise.resolve({});
    delete gates[op];
    g.reached.resolve();
    return g.release.promise;
  };

  const host: AgentHost = {
    kind: "t3",
    start: ({ project, title, message }) =>
      Effect.flatMap(
        Effect.promise(() => gate("start")),
        (o) => {
          calls.push({ op: "start", message });
          const threadId = `ct-${++next}`;
          if (o.apply !== false) threads.set(threadId, { project, title, state: "busy", texts: [message], version: 1 });
          if (o.fail) return Effect.fail(o.fail);
          return Effect.succeed({ threadId, raw: { threadId } });
        },
      ),
    send: ({ threadId, message }) =>
      Effect.flatMap(
        Effect.promise(() => gate("send")),
        (o) => {
          calls.push({ op: "send", threadId, message });
          const t = threads.get(threadId);
          if (!t) return Effect.fail(new HostError({ code: "host_failed", message: "no such thread", ambiguous: false }));
          if (o.apply !== false) {
            t.texts.push(message);
            t.version++;
            t.state = "busy";
          }
          if (o.fail) return Effect.fail(o.fail);
          return Effect.succeed({ raw: { threadId, delivery: o.answered ? "answered" : "queued" } });
        },
      ),
    status: (threadId) =>
      Effect.suspend(() => {
        calls.push({ op: "status", threadId });
        if (statusFailure) return Effect.fail(statusFailure);
        const t = threads.get(threadId);
        if (!t) return Effect.fail(new HostError({ code: "host_failed", message: "no such thread", ambiguous: false }));
        return Effect.succeed({ state: t.state, recentUserTexts: t.texts.slice(-20), fingerprint: `v${t.version}` });
      }),
    listThreads: (project) =>
      Effect.sync(() => {
        calls.push({ op: "list" });
        return [...threads.entries()]
          .filter(([, t]) => t.project === project)
          .map(([threadId, t]): HostThread => ({ threadId, title: t.title, archived: false }));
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
    addThread: (threadId: string, project: string, title: string, state: HostThreadState = "idle") => {
      threads.set(threadId, { project, title, state, texts: [], version: 1 });
    },
    failStatus: (e: HostError | null) => {
      statusFailure = e;
    },
  };
};

export type ControlledHost = ReturnType<typeof makeControlledHost>;
