import { AppError, notFound, toAppError } from "./errors.ts";
import type { Store } from "./store.ts";

/** Minimal MCP server over Streamable HTTP (JSON responses, stateless). */
export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
export const SERVER_VERSION = "0.1.0";

const SECTIONS_SCHEMA = {
  type: "array",
  minItems: 1,
  description:
    "Full ordered list of sections. Keep the `id` of every existing section; omit `id` for new sections. Body is a Markdown subset: #/##/### headings, paragraphs, - or 1. lists, ``` code, ![caption](annotation:<annotationId>) to embed a Nomad drawing.",
  items: {
    type: "object",
    required: ["title", "body"],
    properties: {
      id: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$" },
      title: { type: "string", maxLength: 200 },
      body: { type: "string", maxLength: 50000 },
    },
    additionalProperties: false,
  },
} as const;

const RESOLVES_SCHEMA = {
  type: "array",
  items: { type: "string" },
  description: "Annotation ids this revision addresses; the Nomad shows them as resolved.",
} as const;

export const TOOLS = [
  {
    name: "manual_annotations",
    title: "Read Nomad annotations",
    description:
      "Handwritten prompts and notes from the Supernote Nomad, with their images (the lasso or page drawing), position, page context and, for notes on a document, the section exactly as the user saw it. status 'pending' (default) returns unhandled annotations and marks them seen; 'all' returns history without changing anything.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "The manual-session id from the wake-up message." },
        documentId: { type: "string" },
        status: { type: "string", enum: ["pending", "all"], default: "pending" },
        includeImages: { type: "boolean", default: true },
        includePageImages: { type: "boolean", default: false, description: "Also attach the full-page context image when the device sent one." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: true },
  },
  {
    name: "manual_publish",
    title: "Publish a document to the Nomad",
    description:
      "Publishes a new document for a session as revision 1. The Nomad renders each section as its own page image; section ids stay stable across revisions so notes can target them.",
    inputSchema: {
      type: "object",
      required: ["sessionId", "title", "sections"],
      properties: {
        sessionId: { type: "string" },
        title: { type: "string", maxLength: 200 },
        sections: SECTIONS_SCHEMA,
        resolves: RESOLVES_SCHEMA,
        note: { type: "string", maxLength: 2000, description: "Short change note shown in the revision history." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: false },
  },
  {
    name: "manual_update",
    title: "Update a published document",
    description:
      "Creates the next revision from the full section list. Pass the revision you edited as baseRevision. If others changed the document meanwhile, non-overlapping section edits are merged; overlapping ones return a conflict (nothing is written): re-read with manual_list and retry. The result lists annotations that arrived while you worked.",
    inputSchema: {
      type: "object",
      required: ["documentId", "baseRevision", "sections"],
      properties: {
        documentId: { type: "string" },
        baseRevision: { type: "integer", minimum: 1 },
        title: { type: "string", maxLength: 200 },
        sections: SECTIONS_SCHEMA,
        resolves: RESOLVES_SCHEMA,
        note: { type: "string", maxLength: 2000 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, idempotentHint: false },
  },
  {
    name: "manual_list",
    title: "List sessions, documents and revisions",
    description:
      "No arguments: recent sessions with pending counts and documents. sessionId: that session's documents. documentId: revision history, annotation status per section, and the editable source of `revision` (default latest).",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        documentId: { type: "string" },
        revision: { type: "integer", minimum: 1 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
] as const;

type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

interface ToolResult {
  content: Content[];
  structuredContent?: unknown;
  isError?: boolean;
}

const json = (value: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  structuredContent: value,
});

const str = (v: unknown, field: string): string => {
  if (typeof v !== "string" || v.length === 0) throw new AppError({ status: 400, code: "invalid_arguments", message: `${field} must be a non-empty string` });
  return v;
};
const optStr = (v: unknown, field: string) => (v === undefined || v === null ? undefined : str(v, field));
const optInt = (v: unknown, field: string, min = 1) => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min) {
    throw new AppError({ status: 400, code: "invalid_arguments", message: `${field} must be an integer >= ${min}` });
  }
  return v;
};
const reqInt = (v: unknown, field: string) => {
  const n = optInt(v, field);
  if (n === undefined) throw new AppError({ status: 400, code: "invalid_arguments", message: `${field} is required` });
  return n;
};
const strArray = (v: unknown, field: string): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
    throw new AppError({ status: 400, code: "invalid_arguments", message: `${field} must be an array of strings` });
  }
  return v as string[];
};

export const callTool = (store: Store, name: string, args: Record<string, unknown>): ToolResult => {
  switch (name) {
    case "manual_annotations": {
      const status = args.status === "all" ? "all" : "pending";
      const limit = Math.min(50, optInt(args.limit, "limit") ?? 20);
      const r = store.agentAnnotations({
        sessionId: optStr(args.sessionId, "sessionId"),
        documentId: optStr(args.documentId, "documentId"),
        status,
        limit,
      });
      const content: Content[] = [
        {
          type: "text",
          text: JSON.stringify({ annotations: r.annotations, remaining: r.remaining }, null, 2),
        },
      ];
      if (args.includeImages !== false) {
        for (const row of r.rows) {
          const img = store.getBlob(row.image_blob_id);
          if (img) {
            content.push({ type: "text", text: `Image of annotation ${row.id} (${row.kind}):` });
            content.push({ type: "image", data: Buffer.from(img.bytes).toString("base64"), mimeType: img.mime });
          }
          if (args.includePageImages === true && row.page_blob_id) {
            const page = store.getBlob(row.page_blob_id);
            if (page) {
              content.push({ type: "text", text: `Full page context of annotation ${row.id}:` });
              content.push({ type: "image", data: Buffer.from(page.bytes).toString("base64"), mimeType: page.mime });
            }
          }
        }
      }
      return { content, structuredContent: { annotations: r.annotations, remaining: r.remaining } };
    }
    case "manual_publish":
      return json(
        store.publish({
          sessionId: str(args.sessionId, "sessionId"),
          title: args.title,
          sections: args.sections,
          resolves: strArray(args.resolves, "resolves"),
          note: optStr(args.note, "note") ?? null,
        }),
      );
    case "manual_update": {
      const r = store.update({
        documentId: str(args.documentId, "documentId"),
        baseRevision: reqInt(args.baseRevision, "baseRevision"),
        title: args.title,
        sections: args.sections,
        resolves: strArray(args.resolves, "resolves"),
        note: optStr(args.note, "note") ?? null,
      });
      if (r.status === "conflict") {
        return {
          ...json({
            ...r,
            hint: "Nothing was written. Call manual_list with this documentId to read the current revision, re-apply your change to the conflicting sections, and retry with baseRevision = currentRevision.",
          }),
          isError: true,
        };
      }
      return json(r);
    }
    case "manual_list": {
      const documentId = optStr(args.documentId, "documentId");
      if (documentId) return json(store.agentDocument(documentId, optInt(args.revision, "revision")));
      const sessionId = optStr(args.sessionId, "sessionId");
      if (sessionId) {
        if (!store.getSessionRow(sessionId)) notFound("Session");
        return json({ sessionId, documents: store.listDocuments(sessionId) });
      }
      return json({ sessions: store.listSessions() });
    }
    default:
      throw new AppError({ status: 404, code: "unknown_tool", message: `Unknown tool ${name}` });
  }
};

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const rpcError = (id: JsonRpcRequest["id"], code: number, message: string) => ({
  jsonrpc: "2.0" as const,
  id: id ?? null,
  error: { code, message },
});

/** Returns the JSON-RPC response, or null for notifications (HTTP 202). */
export const handleMcp = (store: Store, body: unknown): unknown | null => {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return rpcError(null, -32600, "Invalid request");
  }
  const req = body as JsonRpcRequest;
  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") return rpcError(req.id, -32600, "Invalid request");
  const isNotification = req.id === undefined;
  if (isNotification) return null;
  const ok = (result: unknown) => ({ jsonrpc: "2.0" as const, id: req.id, result });
  switch (req.method) {
    case "initialize": {
      const requested = req.params?.protocolVersion;
      const protocolVersion = MCP_PROTOCOL_VERSIONS.includes(requested as never) ? requested : MCP_PROTOCOL_VERSIONS[1];
      return ok({
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "manual", title: "Manual (Supernote Nomad bridge)", version: SERVER_VERSION },
        instructions:
          "Manual relays handwritten prompts from a Supernote Nomad. Read them with manual_annotations, answer by publishing documents with manual_publish, and revise with manual_update. Follow the `manual` skill.",
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      const name = req.params?.name;
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      if (typeof name !== "string") return rpcError(req.id, -32602, "Missing tool name");
      if (!TOOLS.some((t) => t.name === name)) return rpcError(req.id, -32602, `Unknown tool ${name}`);
      try {
        return ok(callTool(store, name, args));
      } catch (e) {
        const err = toAppError(e);
        if (err.status >= 500) console.error("tool failed", e);
        return ok({
          content: [{ type: "text", text: JSON.stringify({ error: err.code, message: err.message, details: err.details }) }],
          isError: true,
        });
      }
    }
    default:
      return rpcError(req.id, -32601, `Method not found: ${req.method}`);
  }
};
