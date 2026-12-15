/**
 * A local T3 Code MCP server for tests: real HTTP on 127.0.0.1, the official
 * SDK's streamable HTTP server transport, and the OAuth surface of
 * pingdotgg/t3code@eb75b8a apps/server/src/auth/McpOAuth.ts (RFC 9728 / 8414
 * metadata, signed dynamic registration, PKCE S256, single-use 60 s codes,
 * `authorization_code` only, `iss` on the redirect, resource check, loopback
 * redirects matched without the port).
 *
 * Tool shapes follow packages/contracts/src/orchestratorMcp.ts and the
 * toolkits (t3_thread_list / read / send / launch, t3_project_list,
 * t3_pending_request). Receipts are keyed like OrchestratorMcpService
 * `stableCommandId`: `client:<OAuth session>` + operation + clientRequestId, so
 * a retry dedupes only under the same sign-in. `t3_thread_send` with
 * `mode: "queue"` queues a new turn and never answers a pending question; any
 * other mode is refused while a question is pending
 * (`orchestratorMcpQuestionBlocksSend`).
 *
 * Declared failures are encoded like Effect's McpServer (effect 4.2) does for a
 * Toolkit failure: `isError: true` and the JSON-encoded
 * `OrchestratorMcpFailure` as the only text block, without structuredContent.
 * A client's writes are capped at the access it was approved with
 * (McpInvocationContext.clientModeCeiling): a thread launched by it inherits
 * that runtime mode, and a send to a thread running above it is refused with
 * `runtime_mode_escalation_denied` before any receipt or dispatch
 * (threadAccess.assertTargetWithinLimits).
 *
 * Synthetic data only. State is in memory; `read()` returns a copy, `write()`
 * mutates it.
 */
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  isInitializeRequest,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

export interface FakeThread {
  threadId: string;
  title: string;
  /** T3 project id. */
  project: string;
  status: string;
  pendingRequestCount: number;
  messages: { role: string; text: string }[];
  archived?: boolean;
  readOnly?: boolean;
  /**
   * A question the running turn raises at the very next write (the window
   * between Manual's status read and its send). Becomes visible then.
   */
  pendingQuestion?: boolean;
  /** Messages that answered a question. Must stay empty: Manual never answers. */
  answers?: string[];
  /** Turns queued behind the active one (`mode: "queue"`). */
  queued?: string[];
  /** T3 runtime mode; the user can raise it in T3. Default "full-access". */
  runtimeMode?: string;
}

export interface FakeCall {
  /** `[tool, verb]`: verb is start | send | read | list | projects | pending_request | wait. */
  argv: string[];
  /** The message of a write, else null. */
  stdin: string | null;
  tool: string;
  args: Record<string, unknown>;
  namespace: string;
}

export interface FakeT3State {
  nextId: number;
  threads: Record<string, FakeThread>;
  calls: FakeCall[];
  /**
   * Failure for the next tools/call: "error" (declared orchestration_error),
   * "denied" (capability_denied), "garbage" (non-JSON success), "hang" (no
   * answer, nothing applied), "apply-then-hang" (applied, reply lost),
   * "unauthorized" (HTTP 401), "code:<code>" (declared failure with that
   * OrchestratorMcpFailure code, nothing applied).
   */
  failNext: string | null;
  /** When set, `failNext` waits for a call to this tool. */
  failTool?: string | null;
}

export interface FakeT3Options {
  projects: { id: string; title: string }[];
  /** What the simulated user approves on the sign-in page. */
  approval: "full-access" | "approval-required" | "read-only" | "deny";
  hiddenTools: string[];
  /** Contract drift: `t3_thread_send.mode` without "queue". */
  dropQueueMode: boolean;
  tokenTtlSeconds: number;
  /** Not T3 behaviour (T3 issues no refresh token): exercises the SDK refresh path. */
  issueRefreshTokens: boolean;
  /** The session DELETE never answers (a wedged server). */
  hangDelete: boolean;
}

const VERB: Record<string, string> = {
  t3_thread_launch: "start",
  t3_thread_send: "send",
  t3_thread_read: "read",
  t3_thread_list: "list",
  t3_project_list: "projects",
  t3_pending_request: "pending_request",
  t3_thread_wait: "wait",
};

const WRITES = new Set(["t3_thread_launch", "t3_thread_send", "t3_pending_request"]);

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

const SCOPES = ["orchestration:read", "orchestration:operate"];

const RUNTIME_RANK: Record<string, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

/** McpInvocationContext.clientModeCeiling: read-only clients never reach a write. */
const ceilingOf = (access: FakeT3Options["approval"]) =>
  access === "full-access" ? "full-access" : "approval-required";

const tools = (dropQueueMode: boolean) => {
  const env = { type: "string", description: "Linked environment to act in. Omit for this one." };

  return [
    {
      name: "t3_project_list",
      description: "List projects. Pages can shift.",
      inputSchema: {
        type: "object",
        properties: {
          environmentId: env,
          cursor: { type: "integer", minimum: 0 },
          limit: { type: "integer", minimum: 1 },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    {
      name: "t3_thread_list",
      description:
        "List threads newest first, in one project or with `allProjects`. Page with `cursor`.",
      inputSchema: {
        type: "object",
        properties: {
          environmentId: env,
          projectId: { type: "string" },
          allProjects: { type: "boolean" },
          statuses: { type: "array", items: { type: "string" } },
          titleContains: { type: "string" },
          settled: { type: "boolean" },
          snoozed: { type: "boolean" },
          includeSubagents: { type: "boolean" },
          cursor: { type: "integer", minimum: 0 },
          limit: { type: "integer", minimum: 1 },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    {
      name: "t3_thread_read",
      description: "Read any thread by id. Newest first; older: `beforePosition=earlierPosition`.",
      inputSchema: {
        type: "object",
        required: ["threadId"],
        properties: {
          environmentId: env,
          threadId: { type: "string" },
          itemId: { type: "string" },
          textOffset: { type: "integer", minimum: 0 },
          view: { type: "string", enum: ["messages", "activity"] },
          afterPosition: { type: "integer", minimum: -1 },
          beforePosition: { type: "integer", minimum: 0 },
          limit: { type: "integer", minimum: 1 },
          runLimit: { type: "integer", minimum: 1 },
          maxCharsPerItem: { type: "integer", minimum: 1 },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    {
      name: "t3_thread_send",
      description:
        "Message a thread. `mode:'auto'` starts an idle thread, steers a running turn, or queues. `queue`: new turn.",
      inputSchema: {
        type: "object",
        required: ["threadId", "message"],
        properties: {
          environmentId: env,
          threadId: { type: "string" },
          message: { type: "string", maxLength: 120000 },
          mode: {
            type: "string",
            enum: dropQueueMode
              ? ["auto", "steer", "restart"]
              : ["auto", "queue", "steer", "restart"],
          },
          freshContext: { type: "boolean" },
          outputSchema: { type: "object" },
          clientRequestId: {
            type: "string",
            maxLength: 256,
            description: "Reuse it to retry the same call. A new call gets a new key.",
          },
        },
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    {
      name: "t3_thread_launch",
      description:
        "Create a top-level thread in its workspace before starting. On error or lost reply, reuse `clientRequestId`.",
      inputSchema: {
        type: "object",
        required: ["title"],
        properties: {
          environmentId: env,
          projectId: { type: "string" },
          scratch: { type: "boolean" },
          title: { type: "string" },
          generateTitle: { type: "boolean" },
          modelSelection: {},
          runtimeMode: { type: "string" },
          interactionMode: { type: "string" },
          workspaceStrategy: {},
          message: { type: "string", maxLength: 120000 },
          attachments: { type: "array" },
          outputSchema: { type: "object" },
          clientRequestId: { type: "string", maxLength: 256 },
          notifyOnCompletion: { type: "boolean" },
        },
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    {
      name: "t3_pending_request",
      description: "Read or answer a pending question or approval.",
      inputSchema: {
        type: "object",
        properties: {
          threadId: { type: "string" },
          requestId: { type: "string" },
          action: { type: "string" },
        },
      },
      annotations: { destructiveHint: true },
    },
    {
      name: "t3_thread_wait",
      description: "Wait for a thread's run.",
      inputSchema: {
        type: "object",
        properties: { threadId: { type: "string" }, timeoutMs: { type: "integer" } },
      },
      annotations: { readOnlyHint: true },
    },
  ];
};

interface Session {
  readonly sessionId: string;
  readonly token: string;
  readonly access: FakeT3Options["approval"];
  readonly expiresAt: number;
  revoked: boolean;
}

const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");

const parseRedirect = (value: string): URL | undefined => {
  if (value.length > 512 || value.includes("#")) return undefined;

  try {
    const url = new URL(value);

    const ok =
      url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));

    return ok && !url.username && !url.password ? url : undefined;
  } catch {
    return undefined;
  }
};

/** Loopback redirects ignore port (RFC 8252 §7.3); HTTPS redirects match exactly (McpOAuth.redirectMatches). */
const redirectMatches = (registered: string, presented: string) => {
  const l = parseRedirect(registered);
  const r = parseRedirect(presented);

  if (!l || !r) return false;

  if (l.protocol === "https:" || r.protocol === "https:") return l.href === r.href;

  return l.hostname === r.hostname && l.pathname === r.pathname && l.search === r.search;
};

const readBody = (req: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => (data += c));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });

const json = (
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) => {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(body));
};

export const DEFAULT_PROJECTS = [
  { id: "proj-locus", title: "Locus" },
  { id: "proj-atlas", title: "Atlas" },
];

export const startFakeT3 = async (overrides: Partial<FakeT3Options> = {}) => {
  const options: FakeT3Options = {
    projects: DEFAULT_PROJECTS,
    approval: "full-access",
    hiddenTools: [],
    dropQueueMode: false,
    tokenTtlSeconds: 30 * 24 * 3600,
    issueRefreshTokens: false,
    hangDelete: false,
    ...overrides,
  };

  const state: FakeT3State = { nextId: 0, threads: {}, calls: [], failNext: null };
  const signingKey = randomBytes(32);

  const codes = new Map<
    string,
    {
      clientId: string;
      redirectUri: string;
      challenge: string;
      resource: string;
      access: FakeT3Options["approval"];
      expiresAt: number;
    }
  >();

  const sessionsByToken = new Map<string, Session>();
  const refreshTokens = new Map<string, Session>();
  const receipts = new Map<string, unknown>();
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const hangs: (() => void)[] = [];
  const oauth = { registrations: 0, authorizations: [] as URL[], tokens: 0, refreshes: 0 };
  let origin = "";

  const signClientId = (name: string, redirectUris: string[]) => {
    const payload = b64(JSON.stringify({ v: 1, n: name, r: redirectUris }));

    return `${payload}.${createHmac("sha256", signingKey).update(payload).digest("base64url")}`;
  };

  const parseClientId = (id: string): { name: string; redirectUris: string[] } | undefined => {
    const [payload, sig] = id.split(".");

    if (
      !payload ||
      !sig ||
      createHmac("sha256", signingKey).update(payload).digest("base64url") !== sig
    )
      return undefined;

    const p = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      n: string;
      r: string[];
    };

    return { name: p.n, redirectUris: p.r };
  };

  const scopesFor = (access: FakeT3Options["approval"]) =>
    access === "read-only" ? ["orchestration:read"] : SCOPES;

  const issue = (access: FakeT3Options["approval"]) => {
    const session: Session = {
      sessionId: randomUUID(),
      token: `t3mcp_${randomBytes(24).toString("base64url")}`,
      access,
      expiresAt: Date.now() + options.tokenTtlSeconds * 1000,
      revoked: false,
    };

    sessionsByToken.set(session.token, session);

    const body: Record<string, unknown> = {
      access_token: session.token,
      token_type: "Bearer",
      expires_in: options.tokenTtlSeconds,
      scope: scopesFor(access).join(" "),
    };

    if (options.issueRefreshTokens) {
      const rt = `t3rt_${randomBytes(24).toString("base64url")}`;
      refreshTokens.set(rt, session);
      body.refresh_token = rt;
    }

    return body;
  };

  // ------------------------------------------------------------- orchestration

  const detail = (t: FakeThread) => ({
    threadId: t.threadId,
    projectId: t.project,
    title: t.title,
    createdBy: "agent",
    creationSource: "mcp",
    status: t.status,
    latestRunId: `run-${t.messages.length}`,
    activeRunId: ["running", "waiting"].includes(t.status) ? `run-${t.messages.length}` : null,
    providerInstanceId: "claude",
    model: "fake-model",
    runtimeMode: t.runtimeMode ?? "full-access",
    interactionMode: "default",
    linkedPullRequest: null,
    titleRegeneration: null,
    branch: null,
    worktreePath: null,
    parentThreadId: null,
    relationshipToParent: t.readOnly ? "subagent" : null,
    ...(t.readOnly ? { readOnly: true } : {}),
    runCount: t.messages.length,
    itemCount: t.messages.length,
    pendingRequestCount: t.pendingRequestCount ?? 0,
    ...(t.pendingRequestCount > 0 ? { pendingQuestionRequestIds: ["req-1"] } : {}),
    archived: t.archived ?? false,
    settled: false,
    settledAt: null,
    snoozed: false,
    snoozedUntil: null,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
  });

  type ToolOutcome =
    | { ok: true; data: Record<string, unknown> }
    | { ok: false; code: string; message: string };

  const failure = (code: string, message: string): ToolOutcome => ({ ok: false, code, message });

  const run = (tool: string, args: Record<string, unknown>, session: Session): ToolOutcome => {
    const ns = `client:${session.sessionId}`;

    if (tool === "t3_thread_send") {
      // loadScopedThread + assertTargetWithinLimits run before the receipt lookup.
      const t = state.threads[String(args.threadId)];

      if (!t) return failure("thread_not_found", `Thread ${String(args.threadId)} was not found.`);
      const ceiling = ceilingOf(session.access);
      const mode = t.runtimeMode ?? "full-access";

      if ((RUNTIME_RANK[mode] ?? 99) > RUNTIME_RANK[ceiling]!) {
        return failure(
          "runtime_mode_escalation_denied",
          `Thread "${t.threadId}" runs in ${mode}/default, above this caller's ${ceiling}/default limit. For linked calls, this limit is also capped by the link's approved access. This call does not create an approval request. Have the user act directly in the target thread through an authorized client.`,
        );
      }
    }

    const key =
      typeof args.clientRequestId === "string" ? `${ns}|${tool}|${args.clientRequestId}` : null;

    if (key && receipts.has(key))
      return { ok: true, data: receipts.get(key) as Record<string, unknown> };

    const remember = (data: Record<string, unknown>): ToolOutcome => {
      if (key) receipts.set(key, data);

      return { ok: true, data };
    };

    switch (tool) {
      case "t3_project_list": {
        const cursor = typeof args.cursor === "number" ? args.cursor : 0;
        const limit = Math.min(100, typeof args.limit === "number" ? args.limit : 50);
        const page = options.projects.slice(cursor, cursor + limit);
        const next = cursor + limit < options.projects.length ? cursor + limit : null;

        return {
          ok: true,
          data: {
            projects: page.map((p) => ({
              id: p.id,
              title: p.title,
              workspaceRoot: `/synthetic/${p.id}`,
              defaultModelSelection: null,
              scripts: [],
            })),
            nextCursor: next,
          },
        };
      }

      case "t3_thread_list": {
        if (typeof args.projectId !== "string")
          return failure("invalid_request", "Pass projectId outside a thread.");
        const needle = typeof args.titleContains === "string" ? args.titleContains : null;

        const all = Object.values(state.threads).filter(
          (t) =>
            t.project === args.projectId && !t.archived && (!needle || t.title.includes(needle)),
        );

        const cursor = typeof args.cursor === "number" ? args.cursor : 0;
        const limit = Math.min(100, typeof args.limit === "number" ? args.limit : 50);
        const page = all.slice(cursor, cursor + limit);

        return {
          ok: true,
          data: {
            projectId: args.projectId,
            currentThreadId: null,
            threads: page.map((t) => {
              const {
                activeRunId: _a,
                runCount: _r,
                pendingRequestCount,
                pendingQuestionRequestIds: _q,
                archived: _x,
                branch: _b,
                worktreePath: _w,
                titleRegeneration: _t,
                ...rest
              } = detail(t) as Record<string, unknown>;

              return { ...rest, waitingForInput: (pendingRequestCount as number) > 0 };
            }),
            nextCursor: cursor + limit < all.length ? cursor + limit : null,
            total: all.length,
          },
        };
      }

      case "t3_thread_read": {
        const t = state.threads[String(args.threadId)];

        if (!t)
          return failure("thread_not_found", `Thread ${String(args.threadId)} was not found.`);
        const limit = Math.min(100, typeof args.limit === "number" ? args.limit : 20);

        const end =
          typeof args.beforePosition === "number"
            ? Math.min(args.beforePosition, t.messages.length)
            : t.messages.length;

        const start = Math.max(0, end - limit);

        const items = t.messages
          .map((m, position) => ({
            position,
            visibility: "local",
            sourceThreadId: t.threadId,
            itemId: `item-${position}`,
            runId: `run-${position}`,
            messageId: `msg-${position}`,
            createdBy: m.role === "user" ? "agent" : "provider",
            creationSource: m.role === "user" ? "mcp" : "provider",
            type: m.role === "user" ? "user_message" : "assistant_message",
            status: "completed",
            title: null,
            text: m.text,
            textTruncated: false,
            updatedAt: "2026-12-15T00:00:00.000Z",
          }))
          .slice(start, end)
          .reverse();

        return {
          ok: true,
          data: {
            thread: detail(t),
            recentRuns: [],
            items,
            nextPosition: items[0]?.position ?? null,
            hasMore: start > 0,
            earlierPosition: start > 0 ? start : null,
          },
        };
      }

      case "t3_thread_launch": {
        const project = options.projects.find((p) => p.id === args.projectId);

        if (!project)
          return failure("invalid_request", `Project ${String(args.projectId)} was not found.`);
        const threadId = `thread-${++state.nextId}`;
        const message = typeof args.message === "string" ? args.message : null;
        state.threads[threadId] = {
          threadId,
          title: String(args.title),
          project: project.id,
          status: message ? "running" : "idle",
          pendingRequestCount: 0,
          messages: message ? [{ role: "user", text: message }] : [],
          // An omitted runtimeMode inherits the caller's limit.
          runtimeMode: ceilingOf(session.access),
        };

        return remember({
          threadId,
          link: `t3-thread://v2/env-fake/${threadId}`,
          projectId: project.id,
          modelSelection: { instanceId: "claude", model: "fake-model" },
          runId: message ? "run-1" : null,
          status: message ? "running" : null,
        });
      }

      case "t3_thread_send": {
        const t = state.threads[String(args.threadId)];

        if (!t)
          return failure("thread_not_found", `Thread ${String(args.threadId)} was not found.`);

        if (t.archived) return failure("thread_not_sendable", `Thread ${t.threadId} is archived.`);

        if (t.readOnly)
          return failure(
            "thread_not_sendable",
            `Nothing was sent: thread ${t.threadId} is a subagent its provider runs, so it is read-only.`,
          );
        const mode = typeof args.mode === "string" ? args.mode : "auto";

        if (t.pendingQuestion) {
          // The running turn raises its question now, between Manual's read and this send.
          t.pendingQuestion = false;
          t.pendingRequestCount = 1;
          t.status = "waiting";
        }

        const message = String(args.message);

        if (mode !== "queue" && t.pendingRequestCount > 0) {
          return failure(
            "thread_not_sendable",
            `Nothing was sent: thread ${t.threadId} is waiting on a question, and a message cannot reach it.`,
          );
        }

        const active = ["running", "waiting", "starting", "queued", "preparing"].includes(t.status);

        if (mode === "queue" && active) {
          (t.queued ??= []).push(message);

          return remember({
            threadId: t.threadId,
            messageId: `msg-q-${t.queued.length}`,
            runId: `run-q-${t.queued.length}`,
            status: "queued",
            delivery: "queued",
          });
        }

        t.messages.push({ role: "user", text: message });
        t.status = "running";

        return remember({
          threadId: t.threadId,
          messageId: `msg-${t.messages.length}`,
          runId: `run-${t.messages.length}`,
          status: "starting",
          delivery: active ? "steered" : "started",
        });
      }

      case "t3_pending_request": {
        // Present so a client could call it; Manual never must.
        const t = state.threads[String(args.threadId)];

        if (t && args.action === "respond") {
          (t.answers ??= []).push(String(args.response ?? ""));
          t.pendingRequestCount = 0;
        }

        return { ok: true, data: { ok: true } };
      }

      case "t3_thread_wait":
        return { ok: true, data: { status: "idle" } };
      default:
        return failure("invalid_request", `Unknown tool ${tool}`);
    }
  };

  const mcpServer = (session: Session) => {
    const server = new Server(
      { name: "t3-code-fake", version: "0.0.0" },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: tools(options.dropQueueMode).filter((t) => !options.hiddenTools.includes(t.name)),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const tool = request.params.name;
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      const live = sessionsByToken.get(session.token) ?? session;
      state.calls.push({
        argv: [tool, VERB[tool] ?? tool],
        stdin: WRITES.has(tool) && typeof args.message === "string" ? args.message : null,
        tool,
        args: structuredClone(args),
        namespace: `client:${live.sessionId}`,
      });

      const encode = (o: ToolOutcome) =>
        o.ok
          ? {
              content: [{ type: "text" as const, text: JSON.stringify(o.data) }],
              structuredContent: o.data,
            }
          : {
              isError: true,
              content: [
                {
                  type: "text" as const,
                  text: JSON.stringify({
                    _tag: "OrchestratorMcpFailure",
                    code: o.code,
                    message: o.message,
                  }),
                },
              ],
            };

      if (options.hiddenTools.includes(tool))
        return encode(failure("invalid_request", `Unknown tool ${tool}`));

      if (WRITES.has(tool) && live.access === "read-only") {
        return encode(
          failure(
            "capability_denied",
            "This tool changes the environment, and this MCP client was approved for read-only access.",
          ),
        );
      }

      const targeted = !state.failTool || state.failTool === tool;
      const fail = targeted ? state.failNext : null;

      if (targeted) {
        state.failNext = null;
        state.failTool = null;
      }

      if (fail === "error")
        return encode(
          failure("orchestration_error", "Unable to reach the orchestrator (synthetic)."),
        );

      if (fail?.startsWith("code:"))
        return encode(failure(fail.slice(5), `Refused (synthetic ${fail.slice(5)}).`));

      if (fail === "denied")
        return encode(
          failure(
            "capability_denied",
            "This tool changes the environment, and this MCP client was approved for read-only access.",
          ),
        );

      if (fail === "garbage")
        return {
          content: [{ type: "text" as const, text: "Thread list unavailable (maintenance)" }],
        };

      if (fail === "hang" || fail === "apply-then-hang") {
        if (fail === "apply-then-hang") run(tool, args, live);
        await new Promise<void>((resolve) => hangs.push(resolve));

        return encode(failure("orchestration_error", "server stopped"));
      }

      return encode(run(tool, args, live));
    });

    return server;
  };

  // ------------------------------------------------------------- HTTP

  const unauthorized = (res: ServerResponse, presented: boolean) =>
    json(
      res,
      401,
      { error: "invalid_mcp_credential", message: "A valid T3 Code MCP credential is required." },
      {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"${presented ? ', error="invalid_token"' : ""}`,
      },
    );

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", origin);
    const resource = `${origin}/mcp`;

    if (
      req.method === "GET" &&
      (url.pathname === "/.well-known/oauth-protected-resource" ||
        url.pathname === "/.well-known/oauth-protected-resource/mcp")
    ) {
      return json(res, 200, {
        resource,
        authorization_servers: [origin],
        scopes_supported: SCOPES,
        bearer_methods_supported: ["header"],
        resource_name: "T3 Code",
      });
    }

    if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
      return json(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/mcp/authorize`,
        token_endpoint: `${origin}/oauth/mcp/token`,
        registration_endpoint: `${origin}/oauth/mcp/register`,
        revocation_endpoint: `${origin}/oauth/mcp/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: options.issueRefreshTokens
          ? ["authorization_code", "refresh_token"]
          : ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: SCOPES,
        authorization_response_iss_parameter_supported: true,
      });
    }

    if (req.method === "POST" && url.pathname === "/oauth/mcp/register") {
      const meta = JSON.parse(await readBody(req)) as {
        client_name?: string;
        redirect_uris?: string[];
      };

      const uris = meta.redirect_uris ?? [];

      if (uris.length === 0 || uris.length > 10 || !uris.every((u) => parseRedirect(u))) {
        return json(res, 400, {
          error: "invalid_redirect_uri",
          error_description:
            "Redirect URIs must be https, or http on localhost, 127.0.0.1 or [::1].",
        });
      }

      oauth.registrations++;
      const name = (meta.client_name ?? "MCP client").slice(0, 100);

      return json(res, 201, {
        client_id: signClientId(name, uris),
        client_name: name,
        redirect_uris: uris,
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });
    }

    if (req.method === "GET" && url.pathname === "/oauth/mcp/authorize") {
      oauth.authorizations.push(url);
      const q = url.searchParams;
      const client = parseClientId(q.get("client_id") ?? "");
      const redirectUri = q.get("redirect_uri");

      if (
        !client ||
        !redirectUri ||
        !client.redirectUris.some((r) => redirectMatches(r, redirectUri))
      ) {
        res.writeHead(400, { "content-type": "text/plain" });

        return res.end("This sign-in link sends you to an address the app did not register.");
      }

      const back = (params: Record<string, string | null>) => {
        const target = new URL(redirectUri);

        for (const [k, v] of Object.entries(params)) if (v !== null) target.searchParams.set(k, v);
        res.writeHead(302, { location: target.href });
        res.end();
      };

      const state = q.get("state");
      const challenge = q.get("code_challenge");

      if (q.get("response_type") !== "code")
        return back({ error: "unsupported_response_type", state, iss: origin });

      if (
        q.get("code_challenge_method") !== "S256" ||
        !challenge ||
        !/^[A-Za-z0-9_-]{43}$/.test(challenge)
      ) {
        return back({ error: "invalid_request", state, iss: origin });
      }

      const presented = q.get("resource");

      if (presented !== null && presented.replace(/\/+$/, "") !== resource)
        return back({ error: "invalid_target", state, iss: origin });

      if (options.approval === "deny") return back({ error: "access_denied", state, iss: origin });
      const code = randomBytes(32).toString("base64url");
      codes.set(code, {
        clientId: q.get("client_id")!,
        redirectUri,
        challenge,
        resource,
        access: options.approval,
        expiresAt: Date.now() + 60_000,
      });

      return back({ code, state, iss: origin });
    }

    if (req.method === "POST" && url.pathname === "/oauth/mcp/token") {
      const form = new URLSearchParams(await readBody(req));

      if (form.get("grant_type") === "refresh_token" && options.issueRefreshTokens) {
        const old = refreshTokens.get(form.get("refresh_token") ?? "");

        if (!old)
          return json(res, 400, {
            error: "invalid_grant",
            error_description: "Unknown refresh token.",
          });
        refreshTokens.delete(form.get("refresh_token")!);
        oauth.refreshes++;

        return json(res, 200, issue(old.access));
      }

      if (form.get("grant_type") !== "authorization_code")
        return json(res, 400, {
          error: "unsupported_grant_type",
          error_description: "Only authorization_code is supported.",
        });
      const code = form.get("code");
      const verifier = form.get("code_verifier");
      const pending = code ? codes.get(code) : undefined;

      if (code) codes.delete(code); // spent even when a later check fails

      const ok =
        pending &&
        verifier &&
        pending.expiresAt > Date.now() &&
        pending.clientId === form.get("client_id") &&
        pending.redirectUri === form.get("redirect_uri") &&
        (form.get("resource") === null || form.get("resource")!.replace(/\/+$/, "") === resource) &&
        createHash("sha256").update(verifier).digest("base64url") === pending.challenge;

      if (!ok)
        return json(res, 400, {
          error: "invalid_grant",
          error_description: "The authorization code is invalid or expired.",
        });
      oauth.tokens++;

      return json(res, 200, issue(pending!.access));
    }

    if (url.pathname === "/mcp") {
      if (req.method === "DELETE" && options.hangDelete) {
        await new Promise<void>((resolve) => hangs.push(resolve));
        res.writeHead(200);

        return res.end();
      }

      const header = req.headers.authorization ?? "";
      const token = header.startsWith("Bearer ") ? header.slice(7) : null;
      const session = token ? sessionsByToken.get(token) : undefined;

      if (!session || session.revoked || session.expiresAt <= Date.now())
        return unauthorized(res, token !== null);
      const raw = req.method === "POST" ? await readBody(req) : "";
      const body = raw ? (JSON.parse(raw) as { method?: string }) : undefined;
      const calledTool = (body as { params?: { name?: string } } | undefined)?.params?.name;

      if (
        state.failNext === "unauthorized" &&
        body?.method === "tools/call" &&
        (!state.failTool || state.failTool === calledTool)
      ) {
        state.failNext = null;
        state.failTool = null;

        return unauthorized(res, true);
      }

      const sid = req.headers["mcp-session-id"];
      let transport = typeof sid === "string" ? transports.get(sid) : undefined;

      if (!transport) {
        if (req.method !== "POST" || !body || !isInitializeRequest(body))
          return json(res, 400, {
            jsonrpc: "2.0",
            error: { code: -32000, message: "No valid session" },
            id: null,
          });
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableJsonResponse: true,
          onsessioninitialized: (id) => void transports.set(id, transport!),
          onsessionclosed: (id) => void transports.delete(id),
        });
        await mcpServer(session).connect(transport);
      }

      (req as IncomingMessage & { auth?: unknown }).auth = {
        token: session.token,
        clientId: "fake",
        scopes: scopesFor(session.access),
      };

      return transport.handleRequest(req, res, body);
    }

    res.writeHead(404);
    res.end();
  };

  const http = createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!res.headersSent) json(res, 500, { error: String(e) });
      else res.end();
    });
  });

  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
  origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  return {
    url: `${origin}/mcp`,
    origin,
    options,
    oauth,
    read: (): FakeT3State => structuredClone(state),
    write: (fn: (s: FakeT3State) => void) => fn(state),
    /** Namespaces (`client:<session>`) of every live sign-in, oldest first. */
    namespaces: () => [...sessionsByToken.values()].map((s) => `client:${s.sessionId}`),
    /** T3 Settings → Sharing & access → revoke: every token stops working. */
    revokeAll: () => {
      for (const s of sessionsByToken.values()) s.revoked = true;
    },
    /** T3 is switched off: nothing listens on its port, and nothing it knew is lost. */
    switchOff: () => {
      const { promise, resolve } = Promise.withResolvers<void>();

      http.close(() => resolve());
      http.closeAllConnections();

      return promise;
    },
    switchOn: () => {
      const { promise, resolve } = Promise.withResolvers<void>();

      http.listen(Number(new URL(origin).port), "127.0.0.1", () => resolve());

      return promise;
    },
    /**
     * The user's browser on this machine: opens the sign-in URL, approves (per
     * `options.approval`) and follows the redirect back to the loopback callback.
     */
    browse: async (authorizationUrl: URL) => {
      const r = await fetch(authorizationUrl, { redirect: "manual" });
      const location = r.headers.get("location");

      if (r.status !== 302 || !location) throw new Error(`sign-in page answered ${r.status}`);

      return fetch(location);
    },
    close: async () => {
      for (const resolve of hangs.splice(0)) resolve();

      for (const t of transports.values()) await t.close().catch(() => {});
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
};

export type FakeT3 = Awaited<ReturnType<typeof startFakeT3>>;
