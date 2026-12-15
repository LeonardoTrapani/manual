import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { Effect, Layer, Option, Schema } from "effect";
import type { AgentHostConfig } from "../config.ts";
import {
  HostError,
  NoHost,
  ThreadBinder,
  ThreadWaker,
  type HostThread,
  type HostThreadState,
  type WakeHost,
} from "../core/host.ts";
import { recoverWith } from "../core/dispatcher.ts";
import type { WakeQueuePort } from "../core/wakeQueue.ts";
import { loadT3Credential, OPERATE_SCOPE, T3AuthRequired, type T3Credential } from "./auth.ts";

export { HostError, type HostThread, type HostThreadState };

const isHostError = Schema.is(HostError);

export interface HostStatus {
  readonly state: HostThreadState;
  /**
   * Opaque summary of the thread's progress (latest run, counts, updatedAt), or
   * null when the host reports none. Unchanged across a failed send = evidence
   * that the message never arrived.
   */
  readonly fingerprint: string | null;
  readonly projectId: string | null;
  /** A provider-run subagent: T3 refuses messages to it. */
  readonly readOnly: boolean;
  readonly archived: boolean;
}

/**
 * The narrow contract Manual needs from an agent host. Everything else
 * (images, documents, history) flows through Manual's own MCP server, so any
 * MCP-capable agent works; only waking a thread is host specific.
 *
 * Writes carry a `requestKey` (T3 `clientRequestId`, stable per wake-up) and
 * the `namespace` the caller recorded before the attempt. The host refuses to
 * write under any other namespace, so a replay can never land where the key
 * is unknown and would make a second message.
 */
export interface AgentHost {
  readonly kind: "t3" | "none";
  /** Receipt namespace the next write would use (the current credential), or null without a host. */
  readonly namespace: () => Effect.Effect<string | null, HostError>;
  readonly start: (input: {
    readonly project: string;
    readonly title: string;
    readonly message: string;
    readonly requestKey: string;
    readonly namespace: string | null;
  }) => Effect.Effect<
    { readonly threadId: string | null; readonly projectId: string | null; readonly raw: unknown },
    HostError
  >;
  readonly send: (input: {
    readonly threadId: string;
    readonly message: string;
    readonly requestKey: string;
    readonly namespace: string | null;
  }) => Effect.Effect<{ readonly raw: unknown }, HostError>;
  readonly status: (threadId: string) => Effect.Effect<HostStatus, HostError>;
  /** Whether any item of the thread contains `needle` (newest first, paged). */
  readonly threadContains: (threadId: string, needle: string) => Effect.Effect<boolean, HostError>;
  /** Every thread of `project` whose title contains `needle` (all pages), or a failure: never a partial list. */
  readonly findThreads: (
    project: string,
    needle: string,
  ) => Effect.Effect<readonly HostThread[], HostError>;
  /** The thread with exactly this id when it belongs to `project`, else null. */
  readonly getThread: (
    project: string,
    threadId: string,
  ) => Effect.Effect<HostThread | null, HostError>;
}

/** Thread ids in `project` whose title contains `needle` (crash recovery for `start`). */
export const findThreadsByTitle = (host: AgentHost, project: string, needle: string) =>
  Effect.map(host.findThreads(project, needle), (list) =>
    list.filter((t) => t.title.includes(needle)).map((t) => t.threadId),
  );

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Maps an OrchestratorMcpThreadDetail (`t3_thread_read` → `thread`) to a host status. */
export const statusFromThreadDetail = (thread: unknown): HostStatus => {
  const unknown: HostStatus = {
    state: "unknown",
    fingerprint: null,
    projectId: null,
    readOnly: false,
    archived: false,
  };

  if (!isObject(thread)) return unknown;
  const status = typeof thread.status === "string" ? thread.status : "";

  // A missing pendingRequestCount means the contract changed: fail closed.
  const pending =
    typeof thread.pendingRequestCount === "number" ? thread.pendingRequestCount : null;

  const questions = Array.isArray(thread.pendingQuestionRequestIds)
    ? thread.pendingQuestionRequestIds.length
    : 0;

  const state: HostThreadState =
    pending === null
      ? "unknown"
      : pending > 0 || questions > 0 || status === "waiting"
        ? "needs_input"
        : ["preparing", "queued", "starting", "running"].includes(status)
          ? "busy"
          : ["idle", "completed", "interrupted", "failed", "cancelled", "rolled_back"].includes(
                status,
              )
            ? "idle"
            : "unknown";

  const progress = Object.fromEntries(
    (["latestRunId", "runCount", "itemCount", "updatedAt"] as const)
      .filter((k) => typeof thread[k] === "string" || typeof thread[k] === "number")
      .map((k) => [k, thread[k]]),
  );

  return {
    state,
    fingerprint: Object.keys(progress).length > 0 ? JSON.stringify(progress) : null,
    projectId: typeof thread.projectId === "string" ? thread.projectId : null,
    readOnly: thread.readOnly === true,
    archived: thread.archived === true,
  };
};

// ---------------------------------------------------------------- T3 MCP driver

/** The only T3 tools Manual ever calls. `t3_pending_request` is deliberately absent. */
const T3_TOOLS = [
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_send",
  "t3_thread_launch",
  "t3_project_list",
] as const;

type T3Tool = (typeof T3_TOOLS)[number];

const WRITES = new Set<T3Tool>(["t3_thread_send", "t3_thread_launch"]);

/**
 * T3 `OrchestratorMcpFailure` codes (packages/contracts/src/orchestratorMcp.ts)
 * that `t3_thread_send` / `t3_thread_launch` raise before anything is
 * dispatched (McpToolAccess, loadScopedThread, assertTargetWithinLimits,
 * resolveRuntimeMode, model/provider resolution). Only `orchestration_error`
 * and unknown codes leave the outcome open.
 */
const DEFINITE_FAILURES = new Set([
  "capability_denied",
  "thread_not_found",
  "thread_not_sendable",
  "invalid_request",
  "model_unavailable",
  "provider_unavailable",
  "target_required",
  "parent_not_active",
  "thread_credential_required",
  "runtime_mode_escalation_denied",
  "interaction_mode_escalation_denied",
]);

/**
 * The thread runs in a broader runtime/interaction mode than Manual's OAuth
 * approval allows (T3 caps a client's writes at the access it was approved
 * with: Supervised = `approval-required`). Only a new sign-in with broader
 * access, or the user lowering the thread's mode, clears it.
 */
const ESCALATION_FAILURES = new Set([
  "runtime_mode_escalation_denied",
  "interaction_mode_escalation_denied",
]);

const PAGE = 100;

const MAX_PAGES = 50;

const schemaProps = (tool: Tool | undefined): Record<string, unknown> =>
  tool && isObject(tool.inputSchema) && isObject(tool.inputSchema.properties)
    ? tool.inputSchema.properties
    : {};

const enumOf = (prop: unknown): unknown[] | null => {
  if (!isObject(prop)) return null;

  if (Array.isArray(prop.enum)) return prop.enum;

  for (const key of ["anyOf", "oneOf"] as const) {
    const alts = prop[key];

    if (Array.isArray(alts))
      return alts.flatMap((a) => (isObject(a) && "const" in a ? [a.const] : (enumOf(a) ?? [])));
  }

  return null;
};

/**
 * What Manual relies on, checked against the live `tools/list` before every
 * call: the tool is visible to this client, and the arguments that make the
 * write safe exist (`mode: "queue"`, `clientRequestId`, `projectId`).
 */
export const contractProblems = (tools: readonly Tool[], needed: readonly T3Tool[]): string[] => {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const problems: string[] = [];

  for (const name of needed) {
    const tool = byName.get(name);

    if (!tool) {
      problems.push(`${name} is not visible to this client`);
      continue;
    }

    const props = schemaProps(tool);

    const need = (field: string) => {
      if (!(field in props)) problems.push(`${name} has no ${field} argument`);
    };

    if (name === "t3_thread_send") {
      need("threadId");
      need("message");
      need("clientRequestId");
      const modes = enumOf(props.mode);

      if (!modes || !modes.includes("queue")) problems.push('t3_thread_send has no mode "queue"');
    } else if (name === "t3_thread_launch") {
      for (const f of ["projectId", "title", "message", "clientRequestId"]) need(f);
    } else if (name === "t3_thread_read") {
      for (const f of ["threadId", "limit", "beforePosition"]) need(f);
    } else if (name === "t3_thread_list") {
      for (const f of ["projectId", "titleContains", "cursor", "limit"]) need(f);
    }
  }

  return problems;
};

interface CallOptions {
  /** Write calls must run under exactly this namespace (null: any; reads only). */
  readonly namespace?: string | null;
}

const errorText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

/** The connection was never made: nothing can have reached T3. */
const UNREACHABLE = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
]);

/**
 * The connection dropped (e.g. a pooled keep-alive socket T3 had closed).
 * Before the tool call nothing was written; during it the request may have
 * been read, so a write stays ambiguous.
 */
const DROPPED = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);

/** The first unreachable/dropped Node or undici error code along the `cause` chain. */
const networkCode = (e: unknown): string | null => {
  let cur: unknown = e;

  for (let i = 0; i < 6 && cur; i++) {
    if (
      isObject(cur) &&
      typeof cur.code === "string" &&
      (UNREACHABLE.has(cur.code) || DROPPED.has(cur.code))
    )
      return cur.code;
    cur = isObject(cur) || cur instanceof Error ? (cur as { cause?: unknown }).cause : undefined;
  }

  return null;
};

const isTimeout = (e: unknown) =>
  isObject(e) &&
  (e.code === -32001 || /timed? ?out/i.test(String((e as { message?: unknown }).message)));

/** Structured result of a successful tool call (structuredContent, else the JSON text block). */
const resultData = (result: Record<string, unknown>): unknown => {
  if (isObject(result.structuredContent)) return result.structuredContent;

  const text = Array.isArray(result.content)
    ? result.content.find((c) => isObject(c) && c.type === "text")
    : undefined;

  if (!isObject(text) || typeof text.text !== "string") return null;

  try {
    return JSON.parse(text.text);
  } catch {
    return null;
  }
};

/** `{code, message}` of a declared T3 failure (`isError: true`), in either encoding. */
export const failureOf = (
  result: Record<string, unknown>,
): { code: string | null; message: string } => {
  const sc = result.structuredContent;

  const fromObj = (o: unknown): string | null =>
    isObject(o)
      ? typeof o.code === "string"
        ? o.code
        : isObject(o.error) && typeof o.error.code === "string"
          ? o.error.code
          : null
      : null;

  const text = Array.isArray(result.content)
    ? result.content.find((c) => isObject(c) && c.type === "text")
    : undefined;

  const message = isObject(text) && typeof text.text === "string" ? text.text : "";
  let code = fromObj(sc);

  if (!code) {
    // Effect's McpServer returns a declared failure as `JSON.stringify({_tag, code, message})`
    // in the text block, without structuredContent; a failure raised as an error is its bare message.
    try {
      code = fromObj(JSON.parse(message));
    } catch {
      code = null;
    }
  }

  if (!code) {
    code = /capability_denied|read-only access/.test(message)
      ? "capability_denied"
      : /above this caller's|above the environment link's|is broader than parent mode/.test(message)
        ? "runtime_mode_escalation_denied"
        : null;
  }

  return { code, message };
};

/** Resolves after `ms` (or never blocks shutdown: the timer is unref'd). */
const delay = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });

/** One MCP session: initialize, then every page of `tools/list`. Errors are thrown as they come. */
const openT3Session = async (
  url: string,
  token: string,
  timeout: number,
  fetchFn?: typeof fetch,
) => {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    ...(fetchFn ? { fetch: fetchFn } : {}),
  });

  const client = new Client({ name: "manual", version: "0.1.0" }, { capabilities: {} });

  // The DELETE is a courtesy: bounded so a hung T3 cannot stall a pass or shutdown.
  // client.close() aborts the transport's controller, which cancels a pending DELETE.
  const close = async () => {
    await Promise.race([
      transport.terminateSession().catch(() => {}),
      delay(Math.min(timeout, 5_000)),
    ]);
    await client.close().catch(() => {});
  };

  try {
    await client.connect(transport, { timeout });
    const tools: Tool[] = [];
    let cursor: string | undefined;

    for (let i = 0; i < MAX_PAGES; i++) {
      const page = await client.listTools(cursor ? { cursor } : {}, { timeout });
      tools.push(...page.tools);
      cursor = page.nextCursor;

      if (!cursor) break;
    }

    return { client, tools, close };
  } catch (e) {
    await close();
    throw e;
  }
};

export interface T3CheckReport {
  readonly namespace: string;
  readonly scopes: readonly string[] | null;
  readonly canWrite: boolean;
  readonly problems: readonly string[];
  /** Configured project id → title, or null when T3 lists no such project. */
  readonly projects: Readonly<Record<string, string | null>>;
  /** Every project T3 lists to this sign-in (id → title): what `t3Project` can be set to. */
  readonly available: Readonly<Record<string, string>>;
}

/**
 * `manual t3-check`: read-only. Signs in with the saved credential, checks the
 * tool contract and the granted scopes, and looks up every configured project
 * id with `t3_project_list` (all pages). Starts and sends nothing.
 */
export const checkT3 = async (
  config: Extract<AgentHostConfig, { kind: "t3" }>,
  projectIds: readonly string[],
  options: { readonly fetch?: typeof fetch } = {},
): Promise<T3CheckReport> => {
  const cred = await loadT3Credential(config.url, config.credentialsFile, options.fetch);

  const session = await openT3Session(
    config.url,
    cred.accessToken,
    config.timeoutMs,
    options.fetch,
  );

  try {
    const problems = contractProblems(session.tools, [
      "t3_thread_list",
      "t3_thread_read",
      "t3_thread_send",
      "t3_thread_launch",
    ]);

    const canWrite = cred.scopes === null || cred.scopes.includes(OPERATE_SCOPE);

    if (!canWrite)
      problems.push(
        `approved for ${cred.scopes!.join(" ")} only: wake-ups are held until \`manual t3-login\` is approved as Supervised or higher`,
      );
    const titles = new Map<string, string>();

    if (session.tools.some((t) => t.name === "t3_project_list")) {
      let cursor: number | undefined;

      for (let i = 0; i < MAX_PAGES; i++) {
        const r = (await session.client.callTool(
          {
            name: "t3_project_list",
            arguments: { limit: PAGE, ...(cursor === undefined ? {} : { cursor }) },
          },
          undefined,
          { timeout: config.timeoutMs },
        )) as Record<string, unknown>;

        const data = r.isError ? null : resultData(r);

        if (!isObject(data) || !Array.isArray(data.projects)) {
          problems.push("t3_project_list returned an unexpected result");
          break;
        }

        for (const p of data.projects)
          if (isObject(p) && typeof p.id === "string")
            titles.set(p.id, typeof p.title === "string" ? p.title : p.id);

        if (
          typeof data.nextCursor !== "number" ||
          (cursor !== undefined && data.nextCursor <= cursor)
        )
          break;
        cursor = data.nextCursor;
      }
    } else problems.push("t3_project_list is not visible to this client");
    const projects = Object.fromEntries(projectIds.map((id) => [id, titles.get(id) ?? null]));

    for (const [id, title] of Object.entries(projects))
      if (title === null) problems.push(`project ${id} is not a T3 project id`);

    return {
      namespace: cred.namespace,
      scopes: cred.scopes,
      canWrite,
      problems,
      projects,
      available: Object.fromEntries(titles),
    };
  } finally {
    await session.close();
  }
};

/**
 * T3 Code over its MCP endpoint (streamable HTTP, OAuth bearer from
 * `manual t3-login`). Every operation opens a short session: initialize,
 * `tools/list` (contract check), one tool call, then the session is closed. A
 * local endpoint makes that cheap, and nothing (sessions, tokens, tool lists)
 * goes stale between the dispatcher's rare passes.
 */
export const makeT3Host = (
  config: Extract<AgentHostConfig, { kind: "t3" }>,
  options: { readonly fetch?: typeof fetch } = {},
): AgentHost => {
  const credential = Effect.tryPromise({
    try: () => loadT3Credential(config.url, config.credentialsFile, options.fetch),
    catch: (e) =>
      HostError.make({
        code: "host_auth_required",
        message: "Manual is not signed in to T3",
        detail: e instanceof T3AuthRequired ? e.message : errorText(e),
        ambiguous: false,
      }),
  });

  const call = (tool: T3Tool, args: Record<string, unknown>, opts: CallOptions = {}) =>
    Effect.flatMap(credential, (cred: T3Credential) =>
      Effect.tryPromise({
        try: () => callWith(cred, tool, args, opts),
        catch: (e) =>
          isHostError(e)
            ? e
            : HostError.make({
                code: "host_failed",
                message: `${tool} failed`,
                detail: errorText(e),
                ambiguous: WRITES.has(tool),
              }),
      }),
    );

  const callWith = async (
    cred: T3Credential,
    tool: T3Tool,
    args: Record<string, unknown>,
    opts: CallOptions,
  ): Promise<unknown> => {
    const write = WRITES.has(tool);

    if (write && opts.namespace !== undefined && opts.namespace !== cred.namespace) {
      // The credential changed since the attempt was recorded: this key is unknown under it.
      throw HostError.make({
        code: "host_auth_required",
        message: "The T3 credential changed; the write was not sent",
        ambiguous: false,
      });
    }

    if (write && cred.scopes !== null && !cred.scopes.includes(OPERATE_SCOPE)) {
      throw HostError.make({
        code: "host_permission_denied",
        message: "T3 approved Manual for read-only access",
        detail: `granted scopes: ${cred.scopes.join(" ")}`,
        ambiguous: false,
      });
    }

    const timeout = config.timeoutMs;
    // Everything before the tool call cannot have applied a write.
    let sent = false;

    const fail = (e: unknown): never => {
      if (isHostError(e)) throw e;

      const auth =
        e instanceof UnauthorizedError || (e instanceof StreamableHTTPError && e.code === 401);

      if (auth)
        throw HostError.make({
          code: "host_auth_required",
          message: "T3 rejected Manual's sign-in",
          detail: errorText(e),
          ambiguous: false,
        });

      if (e instanceof StreamableHTTPError && e.code === 403) {
        throw HostError.make({
          code: "host_permission_denied",
          message: "T3 refused the request",
          detail: errorText(e),
          ambiguous: false,
        });
      }

      const net = networkCode(e);
      const unreachable = net !== null && UNREACHABLE.has(net);
      const unavailable = net !== null;
      throw HostError.make({
        code: unavailable ? "host_unavailable" : isTimeout(e) ? "host_timeout" : "host_failed",
        message: `${tool} ${unavailable ? "could not reach T3" : isTimeout(e) ? "timed out" : "failed"}`,
        detail: errorText(e),
        // A refused connection carried nothing; any other failure after the call went out may have applied it.
        ambiguous: write && sent && !unreachable,
      });
    };

    const session = await openT3Session(config.url, cred.accessToken, timeout, options.fetch).catch(
      fail,
    );

    try {
      const problems = contractProblems(session.tools, [tool]);

      if (problems.length > 0) {
        throw HostError.make({
          code: "host_unsupported",
          message: "T3 does not offer what Manual needs",
          detail: problems.join("; "),
          ambiguous: false,
        });
      }

      sent = true;

      const result = (await session.client
        .callTool({ name: tool, arguments: args }, undefined, { timeout })
        .catch(fail)) as Record<string, unknown>;

      if (result.isError === true) {
        const f = failureOf(result);

        if (f.code === "capability_denied") {
          throw HostError.make({
            code: "host_permission_denied",
            message: `T3 refused ${tool}`,
            detail: f.message.slice(0, 300),
            ambiguous: false,
          });
        }

        if (f.code !== null && ESCALATION_FAILURES.has(f.code)) {
          throw HostError.make({
            code: "host_permission_denied",
            message: `T3 refused ${tool}: the thread runs above the access Manual was approved with`,
            detail: f.message.slice(0, 300),
            ambiguous: false,
          });
        }

        if (f.code === "thread_not_sendable" || f.code === "thread_not_found") {
          throw HostError.make({
            code: "thread_not_sendable",
            message: `T3 refused ${tool}: ${f.code}`,
            detail: f.message.slice(0, 300),
            ambiguous: false,
          });
        }

        throw HostError.make({
          code: "host_failed",
          message: `${tool} returned ${f.code ?? "an error"}`,
          detail: f.message.slice(0, 300),
          ambiguous: write && !(f.code !== null && DEFINITE_FAILURES.has(f.code)),
        });
      }

      const data = resultData(result);

      if (!isObject(data))
        throw HostError.make({
          code: "host_invalid_output",
          message: `${tool} returned an unexpected result`,
          ambiguous: write,
        });

      return data;
    } finally {
      await session.close();
    }
  };

  const invalid = (what: string, ambiguous = false) =>
    HostError.make({
      code: "host_invalid_output",
      message: `${what} returned an unexpected result`,
      ambiguous,
    });

  const readThread = (threadId: string, extra: Record<string, unknown> = {}) =>
    Effect.flatMap(
      call("t3_thread_read", { threadId, view: "messages", maxCharsPerItem: 20_000, ...extra }),
      (raw) =>
        isObject(raw) && isObject(raw.thread)
          ? Effect.succeed(raw as Record<string, unknown> & { thread: Record<string, unknown> })
          : Effect.fail(invalid("t3_thread_read")),
    );

  return {
    kind: "t3",
    namespace: () => Effect.map(credential, (c) => c.namespace),
    start: ({ project, title, message, requestKey, namespace }) =>
      Effect.flatMap(
        call(
          "t3_thread_launch",
          { projectId: project, title, message, clientRequestId: requestKey },
          { namespace },
        ),
        (raw) =>
          isObject(raw) && typeof raw.threadId === "string"
            ? Effect.succeed({
                threadId: raw.threadId,
                projectId: typeof raw.projectId === "string" ? raw.projectId : null,
                raw,
              })
            : Effect.fail(invalid("t3_thread_launch", true)),
      ),
    // `queue` dispatches `queue_after_active` with an explicit queue: it starts a new turn and
    // never answers a pending question or approval (T3 ThreadManagementService.sendToThread).
    send: ({ threadId, message, requestKey, namespace }) =>
      Effect.map(
        call(
          "t3_thread_send",
          { threadId, message, mode: "queue", clientRequestId: requestKey },
          { namespace },
        ),
        (raw) => ({ raw }),
      ),
    status: (threadId) =>
      Effect.map(readThread(threadId, { limit: 1 }), (r) => statusFromThreadDetail(r.thread)),
    threadContains: (threadId, needle) =>
      Effect.gen(function* () {
        let before: number | undefined;

        for (let i = 0; i < MAX_PAGES; i++) {
          const r = yield* readThread(threadId, {
            limit: PAGE,
            ...(before === undefined ? {} : { beforePosition: before }),
          });

          const items = Array.isArray(r.items) ? r.items : [];

          if (
            items.some(
              (it) => isObject(it) && typeof it.text === "string" && it.text.includes(needle),
            )
          )
            return true;
          const earlier = r.earlierPosition;

          if (typeof earlier !== "number" || (before !== undefined && earlier >= before))
            return false;
          before = earlier;
        }

        return false;
      }),
    findThreads: (project, needle) =>
      Effect.gen(function* () {
        const out: HostThread[] = [];
        let cursor: number | undefined;

        for (let i = 0; i < MAX_PAGES; i++) {
          const r = yield* call("t3_thread_list", {
            projectId: project,
            titleContains: needle,
            limit: PAGE,
            ...(cursor === undefined ? {} : { cursor }),
          });

          if (!isObject(r) || !Array.isArray(r.threads))
            return yield* Effect.fail(invalid("t3_thread_list"));

          for (const t of r.threads) {
            if (!isObject(t) || typeof t.threadId !== "string" || typeof t.title !== "string")
              return yield* Effect.fail(invalid("t3_thread_list"));

            // The list is scoped by projectId; anything else is a contract break.
            if (t.projectId !== project) return yield* Effect.fail(invalid("t3_thread_list"));
            out.push({
              threadId: t.threadId,
              title: t.title,
              archived: false,
              readOnly: t.readOnly === true,
            });
          }

          const next = r.nextCursor;

          if (next === null || next === undefined) return out;

          if (typeof next !== "number" || (cursor !== undefined && next <= cursor))
            return yield* Effect.fail(invalid("t3_thread_list"));
          cursor = next;
        }

        // Never act on a partial list.
        return yield* Effect.fail(invalid("t3_thread_list"));
      }),
    getThread: (project, threadId) =>
      Effect.catch(
        Effect.map(readThread(threadId, { limit: 1 }), (r): HostThread | null =>
          r.thread.projectId === project && r.thread.threadId === threadId
            ? {
                threadId,
                title: typeof r.thread.title === "string" ? r.thread.title : "",
                archived: r.thread.archived === true,
                readOnly: r.thread.readOnly === true,
              }
            : null,
        ),
        (e: HostError) =>
          e.code === "thread_not_sendable" && /thread_not_found/.test(e.message)
            ? Effect.succeed(null)
            : Effect.fail(e),
      ),
  };
};

const JsonReceipt = Schema.decodeUnknownOption(Schema.Json);

/** The core ports over an adapter that speaks the null-shaped AgentHost contract. */
const portsOf = (host: AgentHost): WakeHost => ({
  kind: host.kind,
  namespace: Effect.suspend(() => Effect.map(host.namespace(), Option.fromNullOr)),
  start: (request) =>
    Effect.map(
      host.start({
        project: request.project,
        title: request.title,
        message: request.message,
        requestKey: request.requestKey,
        namespace: Option.getOrNull(request.namespace),
      }),
      (started) => ({
        threadId: Option.fromNullOr(started.threadId),
        projectId: Option.fromNullOr(started.projectId),
        receipt: Option.getOrNull(JsonReceipt(started.raw)),
      }),
    ),
  send: (request) =>
    Effect.map(
      host.send({
        threadId: request.threadId,
        message: request.message,
        requestKey: request.requestKey,
        namespace: Option.getOrNull(request.namespace),
      }),
      (sent) => Option.getOrNull(JsonReceipt(sent.raw)),
    ),
  status: (threadId) =>
    Effect.map(host.status(threadId), (status) => ({
      state: status.state,
      fingerprint: Option.fromNullOr(status.fingerprint),
      projectId: Option.fromNullOr(status.projectId),
      readOnly: status.readOnly,
      archived: status.archived,
    })),
  threadContains: (threadId, needle) => host.threadContains(threadId, needle),
  findThreads: (project, needle) => host.findThreads(project, needle),
  getThread: (project, threadId) =>
    Effect.map(host.getThread(project, threadId), Option.fromNullOr),
});

/** No host: prompts wait in Manual until an MCP client polls `manual_annotations`. */
const noneHost: AgentHost = {
  kind: "none",
  namespace: () => Effect.succeed(null),
  start: () => Effect.succeed({ threadId: null, projectId: null, raw: null }),
  send: () => Effect.succeed({ raw: null }),
  status: () =>
    Effect.succeed({
      state: "unknown",
      fingerprint: null,
      projectId: null,
      readOnly: false,
      archived: false,
    }),
  threadContains: () => Effect.succeed(false),
  findThreads: () => Effect.succeed([]),
  getThread: () => Effect.succeed(null),
};

/** The adapter a configuration names: T3, or none. */
export const agentHostFor = (config: AgentHostConfig): AgentHost =>
  config.kind === "t3" ? makeT3Host(config) : noneHost;

/** ThreadWaker and ThreadBinder backed by one adapter (T3, or a test host); none is NoHost. */
export const agentHostLayer = (host: AgentHost) => {
  const ports = host.kind === "none" ? NoHost : portsOf(host);

  return Layer.mergeAll(Layer.succeed(ThreadWaker, ports), Layer.succeed(ThreadBinder, ports));
};

/** `manual recover` over an adapter: see `recoverWith`. */
export const recoverSession = (
  store: WakeQueuePort,
  host: AgentHost,
  input: { readonly sessionId: string; readonly threadId: Option.Option<string> },
) => recoverWith(store, portsOf(host), input.sessionId, input.threadId);
