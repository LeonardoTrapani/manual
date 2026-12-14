import { spawn } from "node:child_process";
import { Context, Data, Effect } from "effect";
import { expandHome, type AgentHostConfig } from "./config.ts";

export type HostThreadState = "idle" | "busy" | "needs_input" | "unknown";

export interface HostStatus {
  readonly state: HostThreadState;
  /** Latest user-authored message texts, newest last. Used to detect a delivery marker after a crash. */
  readonly recentUserTexts: readonly string[];
}

export class HostError extends Data.TaggedError("HostError")<{
  readonly message: string;
  /** true when the message may have reached the host anyway (timeout, failure after spawn). */
  readonly ambiguous: boolean;
}> {}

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
  /** Finds a thread in `project` whose title contains `needle` (crash recovery for `start`). */
  readonly findThreadByTitle: (project: string, needle: string) => Effect.Effect<string | null, HostError>;
}

export class AgentHostService extends Context.Service<AgentHostService, AgentHost>()("manual/AgentHost") {}

/** No host: prompts wait in Manual until an agent polls `manual_annotations`. */
export const noneHost: AgentHost = {
  kind: "none",
  start: () => Effect.succeed({ threadId: null, raw: null }),
  send: () => Effect.succeed({ raw: null }),
  status: () => Effect.succeed({ state: "unknown", recentUserTexts: [] }),
  findThreadByTitle: () => Effect.succeed(null),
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
      resume(Effect.fail(new HostError({ message: `Cannot run ${cmd}: ${err.message}`, ambiguous: false })));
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
    return start >= 0 ? JSON.parse(trimmed.slice(start)) : null;
  }
};

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Maps `t3 thread show --json` output (OrchestratorMcpThreadDetail + messages) to a host status. */
export const statusFromT3Show = (raw: unknown): HostStatus => {
  if (!isObject(raw) || !isObject(raw.thread)) return { state: "unknown", recentUserTexts: [] };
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
  return { state, recentUserTexts };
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
      message: `${what} ${r.timedOut ? "timed out" : `exited with ${r.code}`}: ${r.stderr.trim().slice(0, 500)}`,
      ambiguous,
    });

  return {
    kind: "t3",
    start: ({ project, title, message }) =>
      Effect.gen(function* () {
        const r = yield* run("start", ["--title", title, "--json"], [expandHome(project), "-"], message);
        if (r.code !== 0) return yield* Effect.fail(failure("t3 thread start", r, true));
        const raw = parseJson(r.stdout);
        const threadId = isObject(raw) && typeof raw.threadId === "string" ? raw.threadId : null;
        if (!threadId) {
          return yield* Effect.fail(new HostError({ message: "t3 thread start returned no threadId", ambiguous: true }));
        }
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
    findThreadByTitle: (project, needle) =>
      Effect.gen(function* () {
        const r = yield* run("list", ["--project", expandHome(project), "--json"], [], null);
        if (r.code !== 0) return yield* Effect.fail(failure("t3 thread list", r, false));
        const raw = parseJson(r.stdout);
        const list = Array.isArray(raw) ? raw : [];
        const hit = list.find((t) => isObject(t) && typeof t.title === "string" && t.title.includes(needle));
        return isObject(hit) && typeof hit.threadId === "string" ? hit.threadId : null;
      }),
  };
};

export const makeAgentHost = (config: AgentHostConfig): AgentHost =>
  config.kind === "t3" ? makeT3Host(config) : noneHost;
