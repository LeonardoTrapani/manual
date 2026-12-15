import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Cause, Effect, Schema, type ManagedRuntime } from "effect";
import { AgentHostService } from "./agentHost.ts";
import { AppError, toAppError } from "./errors.ts";
import { handleMcp, SERVER_VERSION } from "./mcp.ts";
import { pngInfo } from "./png.ts";
import { renderSectionPng } from "./render.ts";
import { attempt, ConfigService, DispatcherService, StoreService } from "./services.ts";
import type { PromptMeta, UploadedImage } from "./store.ts";

const LIMITS = {
  uploadBytes: 24 * 1024 * 1024,
  imageBytes: 10 * 1024 * 1024,
  inkBytes: 512 * 1024,
  jsonBytes: 2 * 1024 * 1024,
} as const;

const Id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/));

const PromptMetaSchema = Schema.Struct({
  clientId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/)),
  kind: Schema.Literals(["page", "lasso"]),
  createdAt: Schema.optional(Schema.String.check(Schema.isMaxLength(40))),
  target: Schema.Struct({
    // Opaque and path-free: the plugin hashes note path + page into this key.
    pageKey: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/)),
    projectKey: Schema.optional(
      Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,39}$/)),
    ),
    documentId: Schema.optional(Id),
    revision: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    sectionId: Schema.optional(Id),
  }),
  page: Schema.Struct({
    fileKind: Schema.Literals(["NOTE", "DOC"]),
    page: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    width: Schema.optional(Schema.Finite),
    height: Schema.optional(Schema.Finite),
  }),
  rect: Schema.optional(
    Schema.Struct({
      x: Schema.Finite,
      y: Schema.Finite,
      width: Schema.Finite,
      height: Schema.Finite,
    }),
  ),
  text: Schema.optional(Schema.String.check(Schema.isMaxLength(4000))),
});

interface Reply {
  readonly status: number;
  readonly json?: unknown;
  readonly bytes?: Uint8Array;
  readonly mime?: string;
  readonly cache?: string;
}

const ok = (json: unknown, status = 200): Reply => ({ status, json });

const fail = (status: number, code: string, message: string, details?: unknown) =>
  Effect.fail(new AppError({ status, code, message, details }));

const readBody = (req: IncomingMessage, limit: number) =>
  Effect.callback<Buffer, AppError>((resume) => {
    const declared = Number(req.headers["content-length"] ?? "0");

    if (declared > limit) {
      resume(fail(413, "payload_too_large", `Body exceeds ${limit} bytes`));
      req.resume();

      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (c: Buffer) => {
      if (done) return;
      size += c.length;

      if (size > limit) {
        done = true;
        resume(fail(413, "payload_too_large", `Body exceeds ${limit} bytes`));
        req.resume();

        return;
      }

      chunks.push(c);
    });
    req.on("end", () => {
      if (!done) ((done = true), resume(Effect.succeed(Buffer.concat(chunks))));
    });
    req.on("error", (e) => {
      if (!done) ((done = true), resume(fail(400, "bad_body", e.message)));
    });
  });

const parseJsonBody = (buf: Buffer) =>
  Effect.try({
    try: () => JSON.parse(buf.toString("utf8")) as unknown,
    catch: () =>
      new AppError({ status: 400, code: "invalid_json", message: "Body is not valid JSON" }),
  });

const bearer = (req: IncomingMessage): string | null => {
  const h = req.headers.authorization;
  const m = h ? /^Bearer\s+(\S+)$/i.exec(h) : null;

  return m ? m[1]! : null;
};

const authenticate = (req: IncomingMessage, kind: "device" | "agent") =>
  Effect.gen(function* () {
    const store = yield* StoreService;
    const token = bearer(req);
    const id = token ? yield* attempt(() => store.authenticate(token, kind)) : null;

    if (!id) return yield* fail(401, "unauthorized", `A valid ${kind} token is required`);

    return id;
  });

/** Global brute-force guard for pairing: too many failures revoke all outstanding codes. */
const makePairingGuard = () => {
  const failures: number[] = [];
  const WINDOW = 10 * 60_000;
  const MAX = 10;

  const prune = () => {
    const cutoff = Date.now() - WINDOW;

    while (failures.length && failures[0]! < cutoff) failures.shift();
  };

  return {
    locked: () => (prune(), failures.length >= MAX),
    failed: () => (failures.push(Date.now()), prune(), failures.length >= MAX),
  };
};

const imagePart = (form: FormData, name: string, required: boolean) =>
  Effect.gen(function* () {
    const part = form.get(name);

    if (part === null) {
      return required
        ? yield* fail(422, "missing_image", `Multipart field "${name}" (PNG file) is required`)
        : null;
    }

    if (typeof part === "string")
      return yield* fail(422, "invalid_image", `"${name}" must be a file part`);

    if (part.size > LIMITS.imageBytes)
      return yield* fail(413, "image_too_large", `"${name}" exceeds ${LIMITS.imageBytes} bytes`);
    const bytes = new Uint8Array(yield* Effect.promise(() => part.arrayBuffer()));
    const info = pngInfo(bytes);

    if (!info) return yield* fail(415, "unsupported_image", `"${name}" must be a PNG image`);

    return { bytes, width: info.width, height: info.height } satisfies UploadedImage;
  });

const createPrompt = (req: IncomingMessage, deviceId: string) =>
  Effect.gen(function* () {
    const store = yield* StoreService;
    const dispatcher = yield* DispatcherService;
    const ct = req.headers["content-type"] ?? "";

    if (!ct.toLowerCase().startsWith("multipart/form-data")) {
      return yield* fail(
        415,
        "multipart_required",
        "Send multipart/form-data with fields meta, image[, page, ink]",
      );
    }

    const body = yield* readBody(req, LIMITS.uploadBytes);

    const form = yield* Effect.tryPromise({
      try: () =>
        new Request("http://manual.local/", {
          method: "POST",
          headers: { "content-type": ct },
          body,
        }).formData(),
      catch: () =>
        new AppError({
          status: 400,
          code: "invalid_multipart",
          message: "Malformed multipart body",
        }),
    });

    const metaRaw = form.get("meta");

    if (typeof metaRaw !== "string")
      return yield* fail(422, "missing_meta", 'Multipart field "meta" (JSON string) is required');
    const metaJson = yield* parseJsonBody(Buffer.from(metaRaw));

    const meta = yield* Schema.decodeUnknownEffect(PromptMetaSchema)(metaJson).pipe(
      Effect.mapError(
        (e) => new AppError({ status: 422, code: "invalid_meta", message: String(e) }),
      ),
    );

    const inkRaw = form.get("ink");
    let ink: string | null = null;

    if (inkRaw !== null) {
      const text = typeof inkRaw === "string" ? inkRaw : yield* Effect.promise(() => inkRaw.text());

      if (Buffer.byteLength(text) > LIMITS.inkBytes)
        return yield* fail(413, "ink_too_large", `ink exceeds ${LIMITS.inkBytes} bytes`);
      yield* parseJsonBody(Buffer.from(text));
      ink = text;
    }

    const image = yield* imagePart(form, "image", true);
    const page = yield* imagePart(form, "page", false);

    const result = yield* attempt(() =>
      store.createPrompt({ deviceId, meta: meta as PromptMeta, ink, image: image!, page }),
    );

    if (result.wakeScheduled) dispatcher.kick();

    return ok({ prompt: result.prompt, replayed: result.replayed }, result.replayed ? 200 : 202);
  });

const sectionPng = (documentId: string, revision: number, sectionId: string) =>
  Effect.gen(function* () {
    const store = yield* StoreService;
    const config = yield* ConfigService;
    const cached = yield* attempt(() => store.getRender(documentId, revision, sectionId));

    if (cached)
      return {
        status: 200,
        bytes: cached.bytes,
        mime: "image/png",
        cache: "private, max-age=31536000, immutable",
      };
    const { doc, source } = yield* attempt(() => store.requireRevision(documentId, revision));
    const section = source.sections.find((s) => s.id === sectionId);

    if (!section) return yield* fail(404, "not_found", "Section not found");

    const png = yield* attempt(() =>
      renderSectionPng(
        {
          docTitle: source.title,
          documentId: doc.id,
          revision,
          section,
          annotationImage: (id) => store.annotationPng(id, doc.session_id),
        },
        config.render,
      ),
    );

    const info = pngInfo(png)!;
    yield* attempt(() => store.putRender(documentId, revision, sectionId, { bytes: png, ...info }));

    return {
      status: 200,
      bytes: png,
      mime: "image/png",
      cache: "private, max-age=31536000, immutable",
    } satisfies Reply;
  });

type Services = StoreService | ConfigService | DispatcherService | AgentHostService;

const route = (
  req: IncomingMessage,
  url: URL,
  guard: ReturnType<typeof makePairingGuard>,
): Effect.Effect<Reply, AppError, Services> =>
  Effect.gen(function* () {
    const store = yield* StoreService;
    const config = yield* ConfigService;
    const method = req.method ?? "GET";
    const path = url.pathname;
    let m: RegExpExecArray | null;

    if (path === "/v1/health" && method === "GET")
      return ok({ ok: true, name: "manual", version: SERVER_VERSION });

    if (path === "/v1/pair" && method === "POST") {
      if (guard.locked())
        return yield* fail(
          429,
          "pairing_locked",
          "Too many failed attempts. Create a new code later.",
        );
      const body = yield* parseJsonBody(yield* readBody(req, 4096));

      const input = (
        body !== null && typeof body === "object" && !Array.isArray(body) ? body : {}
      ) as { code?: unknown; deviceName?: unknown };

      if (
        typeof input.code !== "string" ||
        typeof input.deviceName !== "string" ||
        input.deviceName.length > 80
      ) {
        return yield* fail(422, "invalid_pairing_request", "Body must be {code, deviceName}");
      }

      const result = yield* Effect.result(
        attempt(() => store.redeemPairingCode(input.code as string, input.deviceName as string)),
      );

      if (result._tag === "Failure") {
        if (guard.failed()) store.revokePairingCodes();

        return yield* Effect.fail(result.failure);
      }

      return ok(
        { deviceId: result.success.deviceId, token: result.success.token, tokenType: "Bearer" },
        201,
      );
    }

    if (path === "/mcp") {
      if (method !== "POST")
        return {
          status: 405,
          json: { error: { code: "method_not_allowed", message: "Use POST" } },
        };
      const origin = req.headers.origin;

      if (
        origin &&
        origin !== config.publicBaseUrl &&
        !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin)
      ) {
        return yield* fail(403, "origin_not_allowed", "Origin not allowed");
      }

      const agentId = yield* authenticate(req, "agent");
      const host = yield* AgentHostService;
      const body = yield* parseJsonBody(yield* readBody(req, LIMITS.jsonBytes));

      const response = yield* Effect.tryPromise({
        try: () => handleMcp({ store, host, agentId }, body),
        catch: toAppError,
      });

      return response === null ? { status: 202 } : ok(response);
    }

    if (!path.startsWith("/v1/device/")) return yield* fail(404, "not_found", "No such route");
    const deviceId = yield* authenticate(req, "device");

    if (path === "/v1/device/projects" && method === "GET") {
      return ok({ projects: config.projects.map((p) => ({ key: p.key, label: p.label })) });
    }

    if (path === "/v1/device/prompts" && method === "POST")
      return yield* createPrompt(req, deviceId);

    if ((m = /^\/v1\/device\/prompts\/([\w-]+)$/.exec(path)) && method === "GET") {
      return ok({ prompt: yield* attempt(() => store.getPrompt(m![1]!)) });
    }

    if ((m = /^\/v1\/device\/prompts\/([\w-]+)\/(image|page)$/.exec(path)) && method === "GET") {
      const blob = yield* attempt(() => store.promptImage(m![1]!, m![2] as "image" | "page"));

      return {
        status: 200,
        bytes: blob.bytes,
        mime: blob.mime,
        cache: "private, max-age=31536000, immutable",
      };
    }

    if ((m = /^\/v1\/device\/sessions\/([\w-]+)$/.exec(path)) && method === "GET") {
      return ok({ session: yield* attempt(() => store.sessionView(m![1]!)) });
    }

    if (path === "/v1/device/documents" && method === "GET") {
      const sessionId = url.searchParams.get("sessionId") ?? undefined;

      return ok({ documents: yield* attempt(() => store.listDocuments(sessionId)) });
    }

    if ((m = /^\/v1\/device\/documents\/([\w-]+)$/.exec(path)) && method === "GET") {
      return ok({ document: yield* attempt(() => store.documentDetail(m![1]!)) });
    }

    if (
      (m = /^\/v1\/device\/documents\/([\w-]+)\/revisions\/(latest|\d+)$/.exec(path)) &&
      method === "GET"
    ) {
      const docId = m[1]!;

      const rev =
        m[2] === "latest"
          ? (yield* attempt(() => store.documentDetail(docId))).latestRevision
          : Number(m[2]);

      return ok({ revision: yield* attempt(() => store.revisionView(docId, rev)) });
    }

    if (
      (m = /^\/v1\/device\/documents\/([\w-]+)\/revisions\/(\d+)\/sections\/([\w-]+)\.png$/.exec(
        path,
      )) &&
      method === "GET"
    ) {
      return yield* sectionPng(m[1]!, Number(m[2]), m[3]!);
    }

    return yield* fail(404, "not_found", "No such route");
  });

const send = (res: ServerResponse, reply: Reply) => {
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (reply.bytes) {
    res.writeHead(reply.status, {
      "Content-Type": reply.mime ?? "application/octet-stream",
      "Content-Length": reply.bytes.byteLength,
      "Cache-Control": reply.cache ?? "no-store",
    });
    res.end(Buffer.from(reply.bytes));
  } else if (reply.json !== undefined) {
    const body = JSON.stringify(reply.json);
    res.writeHead(reply.status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
    });
    res.end(body);
  } else {
    res.writeHead(reply.status, { "Content-Length": 0 });
    res.end();
  }
};

export const makeHttpServer = (runtime: ManagedRuntime.ManagedRuntime<Services, never>): Server => {
  const guard = makePairingGuard();

  return createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://manual.local");

    const program = route(req, url, guard).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          const err = toAppError(Cause.squash(cause));

          if (err.status >= 500) console.error("request failed", req.method, url.pathname, cause);

          return {
            status: err.status,
            json: {
              error: {
                code: err.code,
                message: err.message,
                details: err.status >= 500 ? undefined : err.details,
              },
            },
          } satisfies Reply;
        }),
      ),
    );

    runtime.runPromise(program).then(
      (reply) => send(res, reply),
      (e) => {
        console.error("unhandled", e);
        send(res, {
          status: 500,
          json: { error: { code: "internal", message: "Internal error" } },
        });
      },
    );
  });
};
