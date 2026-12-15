import { spawn } from "node:child_process";
import { Context, Data, Effect } from "effect";
import { expandHome, type AgentHostConfig } from "./config.ts";

export type HostThreadState = "idle" | "busy" | "needs_input" | "unknown";

export interface HostStatus {
  readonly state: HostThreadState;
  /** Latest user-authored message texts, newest last. Used to detect a delivery marker after a crash. */
  readonly recentUserTexts: readonly string[];
  /**
   * Opaque summary of the thread's progress (latest run, counts, updatedAt), or
   * null when the host reports none. Unchanged across a failed send = evidence
   * that the message never arrived.
   */
  readonly fingerprint: string | null;
}

/** Stable, device-safe failure codes. Raw CLI output never leaves the server log. */
export type HostErrorCode = "host_unavailable" | "host_timeout" | "host_failed" | "host_invalid_output";

export class HostError extends Data.TaggedError("HostError")<{
  readonly code: HostErrorCode;
  /** Safe summary (no stderr, no paths). */
  readonly message: string;
  /** Local diagnostics for the server log only. */
  readonly detail?: string;
  /** true when the message may have reached the host anyway (timeout, failure after spawn). */
  readonly ambiguous: boolean;
}> {}

/** A thread as listed by the host for one project. */
export interface HostThread {
  readonly threadId: string;
  readonly title: string;
  readonly archived: boolean;
}

/** Thread ids accepted from agents: opaque, no leading dash (never parsed as a CLI flag), no whitespace. */
export const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/**
 * The narrow contract Manual needs from an agent host. Everything else
 * (images, documents, history) flows through Manual's own MCP server, so any
 * MCP-capable agent works; only waking a thread is host specific.
 */
export interface AgentHost {
  readonly kind: "t3" | "none";
  readonly start: (input: {
    readonly project: string;
    readonly title: string;
    readonly message: string;
  }) => Effect.Effect<{ readonly threadId: string | null; readonly raw: unknown }, HostError>;
  readonly send: (input: {
    readonly threadId: string;
    readonly message: string;
  }) => Effect.Effect<{ readonly raw: unknown }, HostError>;
  readonly status: (threadId: string) => Effect.Effect<HostStatus, HostError>;
  /**
   * Every thread of `project` (complete, all pages), as the host lists them.
   * Fails instead of returning a partial or unparsable list.
   */
  readonly listThreads: (project: string) => Effect.Effect<readonly HostThread[], HostError>;
}

/** Thread ids in `project` whose title contains `needle` (crash recovery for `start`). */
export const findThreadsByTitle = (host: AgentHost, project: string, needle: string) =>
  Effect.map(host.listThreads(project), (list) => list.filter((t) => t.title.includes(needle)).map((t) => t.threadId));

/** The thread with exactly this id in `project`, or null. */
export const findThreadInProject = (host: AgentHost, project: string, threadId: string) =>
  Effect.map(host.listThreads(project), (list) => {
    const hits = list.filter((t) => t.threadId === threadId);
    return hits.length === 1 ? hits[0]! : null;
  });

export class AgentHostService extends Context.Service<AgentHostService, AgentHost>()("manual/AgentHost") {}

/** No host: prompts wait in Manual until an agent polls `manual_annotations`. */
export const noneHost: AgentHost = {
  kind: "none",
  start: () => Effect.succeed({ threadId: null, raw: null }),
  send: () => Effect.succeed({ raw: null }),
  status: () => Effect.succeed({ state: "unknown", recentUserTexts: [], fingerprint: null }),
  listThreads: () => Effect.succeed([]),
};

interface ExecResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

const exec = (argv: readonly string[], stdin: string | null, timeoutMs: number) =>
  Effect.callback<ExecResult, HostError>((resume) => {
    const [cmd, ...args] = argv;
    const child = spawn(cmd!, args, { stdio: ["pipe", "pipe", "pipe"], shell: false });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resume(
        Effect.fail(
          new HostError({ code: "host_unavailable", message: "The host CLI could not be started", detail: err.message, ambiguous: false }),
        ),
      );
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resume(Effect.succeed({ code, stdout, stderr, timedOut }));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdin ?? "");
  });

const parseJson = (text: string): unknown => {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Tolerate log lines before the JSON document.
    const start = trimmed.search(/[[{]/);
    try {
      return start >= 0 ? JSON.parse(trimmed.slice(start)) : null;
    } catch {
      return null;
    }
  }
};

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Maps `t3 thread show --json` output (OrchestratorMcpThreadDetail + messages) to a host status. */
export const statusFromT3Show = (raw: unknown): HostStatus => {
  if (!isObject(raw) || !isObject(raw.thread)) return { state: "unknown", recentUserTexts: [], fingerprint: null };
  const thread = raw.thread;
  const status = typeof thread.status === "string" ? thread.status : "";
  const pending = typeof thread.pendingRequestCount === "number" ? thread.pendingRequestCount : 0;
  const questions = Array.isArray(thread.pendingQuestionRequestIds) ? thread.pendingQuestionRequestIds.length : 0;
  const state: HostThreadState =
    pending > 0 || questions > 0 || status === "waiting"
      ? "needs_input"
      : ["preparing", "queued", "starting", "running"].includes(status)
        ? "busy"
        : ["idle", "completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(status)
          ? "idle"
          : "unknown";
  const messages = Array.isArray(raw.messages) ? raw.messages : [];
  const recentUserTexts = messages
    .filter((m): m is Record<string, unknown> => isObject(m) && m.role === "user" && typeof m.text === "string")
    .map((m) => m.text as string);
  const progress = Object.fromEntries(
    (["latestRunId", "runCount", "itemCount", "updatedAt"] as const)
      .filter((k) => typeof thread[k] === "string" || typeof thread[k] === "number")
      .map((k) => [k, thread[k]]),
  );
  const fingerprint = Object.keys(progress).length > 0 ? JSON.stringify(progress) : null;
  return { state, recentUserTexts, fingerprint };
};

/** Maps `t3 thread list --json` (OrchestratorMcpThreadListItem[]) to threads; null when it is not that shape. */
export const threadsFromT3List = (raw: unknown): HostThread[] | null => {
  if (!Array.isArray(raw)) return null;
  const out: HostThread[] = [];
  for (const t of raw) {
    if (!isObject(t) || typeof t.threadId !== "string" || typeof t.title !== "string") return null;
    out.push({ threadId: t.threadId, title: t.title, archived: t.archived === true });
  }
  return out;
};

/**
 * Adapter for the documented T3 Code host scripts (`t3 thread start|send|show|list`,
 * docs/user/outside-agents.md). Arguments are fixed; the message travels on stdin
 * (`-`), the project comes only from the server's allowlist.
 */
export const makeT3Host = (config: Extract<AgentHostConfig, { kind: "t3" }>): AgentHost => {
  const base = config.baseDir ? ["--base-dir", config.baseDir] : [];
  // Usage is `t3 thread <sub> [flags] <positionals>`: flags always precede positionals.
  const run = (sub: string, flags: readonly string[], positionals: readonly string[], stdin: string | null) =>
    exec([...config.command, "thread", sub, ...flags, ...base, ...positionals], stdin, config.timeoutMs);
  const failure = (what: string, r: ExecResult, ambiguous: boolean) =>
    new HostError({
      code: r.timedOut ? "host_timeout" : "host_failed",
      message: `${what} ${r.timedOut ? "timed out" : `exited with ${r.code}`}`,
      detail: r.stderr.trim().slice(0, 500),
      ambiguous,
    });
  const invalid = (what: string, ambiguous: boolean) =>
    new HostError({ code: "host_invalid_output", message: `${what} printed unexpected output`, ambiguous });

  return {
    kind: "t3",
    start: ({ project, title, message }) =>
      Effect.gen(function* () {
        const r = yield* run("start", ["--title", title, "--json"], [expandHome(project), "-"], message);
        if (r.code !== 0) return yield* Effect.fail(failure("t3 thread start", r, true));
        const raw = parseJson(r.stdout);
        const threadId = isObject(raw) && typeof raw.threadId === "string" ? raw.threadId : null;
        if (!threadId) return yield* Effect.fail(invalid("t3 thread start", true));
        return { threadId, raw };
      }),
    send: ({ threadId, message }) =>
      Effect.gen(function* () {
        const r = yield* run("send", ["--json"], [threadId, "-"], message);
        if (r.code !== 0) return yield* Effect.fail(failure("t3 thread send", r, true));
        return { raw: parseJson(r.stdout) };
      }),
    status: (threadId) =>
      Effect.gen(function* () {
        const r = yield* run("show", ["--messages", "20", "--json"], [threadId], null);
        if (r.code !== 0) return yield* Effect.fail(failure("t3 thread show", r, false));
        return statusFromT3Show(parseJson(r.stdout));
      }),
    listThreads: (project) =>
      Effect.gen(function* () {
        // The CLI pages through every thread of the project (subagents excluded) before printing.
        const r = yield* run("list", ["--project", expandHome(project), "--json"], [], null);
        if (r.code !== 0) return yield* Effect.fail(failure("t3 thread list", r, false));
        const list = threadsFromT3List(parseJson(r.stdout));
        if (!list) return yield* Effect.fail(invalid("t3 thread list", false));
        return list;
      }),
  };
};

export const makeAgentHost = (config: AgentHostConfig): AgentHost =>
  config.kind === "t3" ? makeT3Host(config) : noneHost;
