// The service's HTTP surface as a portable Web handler: a `Request` in, a `Response` out. The Node
// adapter (src/http.ts) and a Worker serve the same routes, limits, status codes and headers. The
// device routes (docs/PROTOCOL.md) and the MCP endpoint share one authentication model: a device
// token for the tablet, an agent token for MCP clients. Agent-host credentials never reach here.

import { Cause, Clock, Context, Effect, Layer, Option, Predicate, Ref, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { ManualConfig } from "../core/config.ts";
import { Dispatcher } from "../core/dispatcher.ts";
import { AppError, attempt, toAppError } from "../core/errors.ts";
import { jsonText, parseJson } from "../core/json.ts";
import { Repository, type Store, type UploadedImage } from "../core/store.ts";
import { McpEndpoint, SERVER_VERSION } from "../mcp/server.ts";
import { DeviceRoute, LIMITS, PairRequest, PromptMeta } from "../protocol/device.ts";
import { pngInfo } from "../render/png.ts";
import { Rasterizer } from "../render/rasterizer.ts";

const IMMUTABLE = "private, max-age=31536000, immutable";

const NOSNIFF = { "X-Content-Type-Options": "nosniff" } as const;

const LOOPBACK_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/u;

const BEARER = /^Bearer\s+(\S+)$/iu;

const PAIRING_WINDOW_MS = 10 * 60_000;

const PAIRING_MAX_FAILURES = 10;

const failWith = (status: number, code: string, message: string) =>
  Effect.fail(new AppError({ status, code, message }));

const jsonResponse = <A>(value: A, status = 200) =>
  Effect.map(
    jsonText(value),
    (text) =>
      new Response(text, {
        status,
        headers: {
          ...NOSNIFF,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      }),
  );

const bytesResponse = (bytes: Uint8Array, mime: string) =>
  new Response(bytes, {
    status: 200,
    headers: {
      ...NOSNIFF,
      "Content-Type": mime,
      "Content-Length": `${bytes.byteLength}`,
      "Cache-Control": IMMUTABLE,
    },
  });

const emptyResponse = (status: number) =>
  new Response(undefined, { status, headers: { ...NOSNIFF, "Content-Length": "0" } });

const tooLarge = (limit: number) =>
  new AppError({ status: 413, code: "payload_too_large", message: `Body exceeds ${limit} bytes` });

const unreadable = (cause: unknown) =>
  new AppError({ status: 400, code: "bad_body", message: "Body could not be read", cause });

/** Stops reading a body: what is left is drained or dropped by the platform. */
const release = (source: { readonly cancel: () => Promise<void> }) =>
  Effect.tryPromise({ try: () => source.cancel(), catch: unreadable }).pipe(Effect.ignore);

/** Releases a body no one read, as when the request was refused before needing it. */
const releaseUnread = (request: Request) =>
  Option.fromNullOr(request.body).pipe(
    Option.filter(() => !request.bodyUsed),
    Option.match({ onNone: () => Effect.void, onSome: release }),
  );

/** What was read so far: the first `size` bytes of `buffer`, which may have room to spare. */
interface Collected {
  readonly buffer: Uint8Array;
  readonly size: number;
}

/**
 * `sofar` followed by `chunk`, within `limit`. The room at least doubles when it runs out, so a
 * body costs time and memory in proportion to its size, however small its chunks are.
 */
const extend = (sofar: Collected, chunk: Uint8Array, limit: number): Collected => {
  const size = sofar.size + chunk.byteLength;

  if (size <= sofar.buffer.byteLength) {
    sofar.buffer.set(chunk, sofar.size);

    return { buffer: sofar.buffer, size };
  }

  const buffer = new Uint8Array(Math.min(limit, Math.max(size, 2 * sofar.buffer.byteLength)));

  buffer.set(sofar.buffer.subarray(0, sofar.size));
  buffer.set(chunk, sofar.size);

  return { buffer, size };
};

/** Reads the stream to its end, giving up (and releasing it) as soon as it exceeds `limit`. */
const collect = (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit: number,
  sofar: Collected,
): Effect.Effect<Uint8Array, AppError> =>
  Effect.tryPromise({
    try: () => reader.read(),
    catch: unreadable,
  }).pipe(
    Effect.flatMap((next) => {
      if (next.done) return Effect.succeed(sofar.buffer.subarray(0, sofar.size));

      if (sofar.size + next.value.byteLength > limit) {
        return Effect.andThen(release(reader), Effect.fail(tooLarge(limit)));
      }

      return collect(reader, limit, extend(sofar, next.value, limit));
    }),
  );

/** The request body, at most `limit` bytes (413 beyond, whether declared or streamed). */
const readBody = (request: Request, limit: number) => {
  const declared = Option.fromNullOr(request.headers.get("content-length")).pipe(
    Option.map(Number),
    Option.getOrElse(() => 0),
  );

  return Option.fromNullOr(request.body).pipe(
    Option.match({
      onNone: () => Effect.succeed(new Uint8Array(0)),
      onSome: (body) =>
        declared > limit
          ? Effect.andThen(release(body), Effect.fail(tooLarge(limit)))
          : collect(body.getReader(), limit, { buffer: new Uint8Array(0), size: 0 }),
    }),
  );
};

const textOf = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

const readJson = (request: Request, limit: number) =>
  Effect.flatMap(readBody(request, limit), (bytes) => parseJson(textOf(bytes)));

const bearerToken = (request: Request) =>
  Option.fromNullOr(request.headers.get("authorization")).pipe(
    Option.flatMap(Str.match(BEARER)),
    Option.flatMap((match) => Arr.get(match, 1)),
  );

const authenticate = (store: Store, request: Request, kind: "device" | "agent") =>
  Effect.gen(function* () {
    const token = bearerToken(request);

    const id = Option.isSome(token)
      ? yield* attempt(() => Option.fromNullOr(store.authenticate(token.value, kind)))
      : Option.none();

    if (Option.isNone(id)) {
      return yield* failWith(401, "unauthorized", `A valid ${kind} token is required`);
    }

    return id.value;
  });

const imagePart = (form: FormData, name: string) =>
  Effect.gen(function* () {
    const part = Option.fromNullOr(form.get(name));

    if (Option.isNone(part)) return Option.none<UploadedImage>();

    if (Predicate.isString(part.value)) {
      return yield* failWith(422, "invalid_image", `"${name}" must be a file part`);
    }

    const file = part.value;

    if (file.size > LIMITS.imageBytes) {
      return yield* failWith(
        413,
        "image_too_large",
        `"${name}" exceeds ${LIMITS.imageBytes} bytes`,
      );
    }

    const buffer = yield* Effect.tryPromise({ try: () => file.arrayBuffer(), catch: unreadable });
    const bytes = new Uint8Array(buffer);
    const info = pngInfo(bytes);

    if (Option.isNone(info)) {
      return yield* failWith(415, "unsupported_image", `"${name}" must be a PNG image`);
    }

    return Option.some<UploadedImage>({ bytes, ...info.value });
  });

const inkPart = (form: FormData) =>
  Effect.gen(function* () {
    const part = Option.fromNullOr(form.get("ink"));

    if (Option.isNone(part)) return Option.none<string>();

    const value = part.value;

    const text = Predicate.isString(value)
      ? value
      : yield* Effect.tryPromise({ try: () => value.text(), catch: unreadable });

    if (new TextEncoder().encode(text).byteLength > LIMITS.inkBytes) {
      return yield* failWith(413, "ink_too_large", `ink exceeds ${LIMITS.inkBytes} bytes`);
    }

    yield* parseJson(text);

    return Option.some(text);
  });

const formOf = (request: Request, contentType: string) =>
  Effect.gen(function* () {
    const body = yield* readBody(request, LIMITS.uploadBytes);

    return yield* Effect.tryPromise({
      try: () => new Response(body, { headers: { "content-type": contentType } }).formData(),
      catch: () =>
        new AppError({
          status: 400,
          code: "invalid_multipart",
          message: "Malformed multipart body",
        }),
    });
  });

const metaOf = (form: FormData) =>
  Effect.gen(function* () {
    const raw = Option.filter(Option.fromNullOr(form.get("meta")), Predicate.isString);

    if (Option.isNone(raw)) {
      return yield* failWith(
        422,
        "missing_meta",
        'Multipart field "meta" (JSON string) is required',
      );
    }

    const value = yield* parseJson(raw.value);

    return yield* Schema.decodeUnknownEffect(PromptMeta)(value).pipe(
      Effect.mapError(
        (error) => new AppError({ status: 422, code: "invalid_meta", message: error.message }),
      ),
    );
  });

interface Services {
  readonly store: Store;
  readonly dispatcher: (typeof Dispatcher)["Service"];
  readonly mcp: (typeof McpEndpoint)["Service"];
  readonly rasterizer: (typeof Rasterizer)["Service"];
  readonly config: (typeof ManualConfig)["Service"];
}

const createPrompt = (services: Services, request: Request, deviceId: string) =>
  Effect.gen(function* () {
    const contentType = request.headers.get("content-type") ?? "";

    if (!Str.startsWith("multipart/form-data")(Str.toLowerCase(contentType))) {
      return yield* failWith(
        415,
        "multipart_required",
        "Send multipart/form-data with fields meta, image[, page, ink]",
      );
    }

    const form = yield* formOf(request, contentType);
    const meta = yield* metaOf(form);
    const ink = yield* inkPart(form);
    const image = yield* imagePart(form, "image");

    if (Option.isNone(image)) {
      return yield* failWith(
        422,
        "missing_image",
        'Multipart field "image" (PNG file) is required',
      );
    }

    const page = yield* imagePart(form, "page");

    const result = yield* attempt(() =>
      services.store.createPrompt({
        deviceId,
        meta,
        ink: Option.getOrNull(ink),
        image: image.value,
        page: Option.getOrNull(page),
      }),
    );

    if (result.wakeScheduled) yield* services.dispatcher.kick;

    return yield* jsonResponse(
      { prompt: result.prompt, replayed: result.replayed },
      result.replayed ? 200 : 202,
    );
  });

const sectionPng = (services: Services, target: readonly [string, number, string]) =>
  Effect.gen(function* () {
    const [documentId, revision, sectionId] = target;
    const { store } = services;

    const cached = yield* attempt(() =>
      Option.fromNullishOr(store.getRender(documentId, revision, sectionId)),
    );

    if (Option.isSome(cached)) return bytesResponse(cached.value.bytes, "image/png");

    const { doc, source } = yield* attempt(() => store.requireRevision(documentId, revision));
    const section = Arr.findFirst(source.sections, (candidate) => candidate.id === sectionId);

    if (Option.isNone(section)) return yield* failWith(404, "not_found", "Section not found");

    const png = yield* services.rasterizer.sectionPng({
      docTitle: source.title,
      documentId: doc.id,
      revision,
      section: section.value,
      annotationImage: (id) => store.annotationPng(id, doc.session_id),
    });

    const info = pngInfo(png);

    if (Option.isSome(info)) {
      const rendered = { bytes: png, ...info.value };

      yield* attempt(() => store.putRender(documentId, revision, sectionId, rendered));
    }

    return bytesResponse(png, "image/png");
  });

/** Brute-force guard for pairing: too many failures in a window revoke every outstanding code. */
const makePairingGuard = Effect.gen(function* () {
  const failures = yield* Ref.make<ReadonlyArray<number>>([]);

  const recent = (times: ReadonlyArray<number>, now: number) =>
    Arr.filter(times, (time) => time >= now - PAIRING_WINDOW_MS);

  const locked = Effect.flatMap(Clock.currentTimeMillis, (now) =>
    Ref.modify(failures, (times) => {
      const kept = recent(times, now);

      return [kept.length >= PAIRING_MAX_FAILURES, kept] as const;
    }),
  );

  const failed = Effect.flatMap(Clock.currentTimeMillis, (now) =>
    Ref.modify(failures, (times) => {
      const kept = recent(Arr.append(times, now), now);

      return [kept.length >= PAIRING_MAX_FAILURES, kept] as const;
    }),
  );

  return { locked, failed };
});

type PairingGuard = Effect.Success<typeof makePairingGuard>;

const pair = (store: Store, guard: PairingGuard, request: Request) =>
  Effect.gen(function* () {
    if (yield* guard.locked) {
      return yield* failWith(
        429,
        "pairing_locked",
        "Too many failed attempts. Create a new code later.",
      );
    }

    const body = yield* readJson(request, LIMITS.pairBytes);

    const input = yield* Schema.decodeUnknownEffect(PairRequest)(body).pipe(
      Effect.mapError(
        (cause) =>
          new AppError({
            status: 422,
            code: "invalid_pairing_request",
            message: "Body must be {code, deviceName}",
            cause,
          }),
      ),
    );

    const paired = yield* attempt(() => store.redeemPairingCode(input.code, input.deviceName)).pipe(
      Effect.tapError(() =>
        Effect.flatMap(guard.failed, (lock) =>
          lock ? attempt(() => store.revokePairingCodes()) : Effect.void,
        ),
      ),
    );

    return yield* jsonResponse(
      { deviceId: paired.deviceId, token: paired.token, tokenType: "Bearer" },
      201,
    );
  });

const mcp = (services: Services, request: Request) =>
  Effect.gen(function* () {
    if (request.method !== "POST") {
      const response = yield* jsonResponse(
        { error: { code: "method_not_allowed", message: "Use POST" } },
        405,
      );

      response.headers.set("Allow", "POST");

      return response;
    }

    const origin = Option.fromNullOr(request.headers.get("origin"));

    const allowed = Option.match(origin, {
      onNone: () => true,
      onSome: (value) =>
        Option.contains(services.config.publicBaseUrl, value) || LOOPBACK_ORIGIN.test(value),
    });

    if (!allowed) return yield* failWith(403, "origin_not_allowed", "Origin not allowed");

    const agentId = yield* authenticate(services.store, request, "agent");
    const body = yield* readJson(request, LIMITS.jsonBytes);
    const response = yield* services.mcp.handle({ agentId, body });

    return yield* Option.match(response, {
      onNone: () => Effect.succeed(emptyResponse(202)),
      onSome: (value) => jsonResponse(value),
    });
  });

const revisionOf = (store: Store, documentId: string, revision: string) =>
  revision === "latest"
    ? Effect.map(
        attempt(() => store.documentDetail(documentId)),
        (detail) => detail.latestRevision,
      )
    : Effect.succeed(Number(revision));

/** A GET route under /v1/device/, by pattern: the captured groups in, the response out. */
const deviceReads = (services: Services, url: URL) => {
  const { store } = services;

  return [
    [
      DeviceRoute.prompt,
      ([id = ""]: ReadonlyArray<string>) =>
        Effect.flatMap(
          attempt(() => store.getPrompt(id)),
          (prompt) => jsonResponse({ prompt }),
        ),
    ],
    [
      DeviceRoute.promptImage,
      ([id = "", which = ""]: ReadonlyArray<string>) =>
        Effect.map(
          attempt(() => store.promptImage(id, which === "page" ? "page" : "image")),
          (blob) => bytesResponse(blob.bytes, blob.mime),
        ),
    ],
    [
      DeviceRoute.session,
      ([id = ""]: ReadonlyArray<string>) =>
        Effect.flatMap(
          attempt(() => store.sessionView(id)),
          (session) => jsonResponse({ session }),
        ),
    ],
    [
      DeviceRoute.document,
      ([id = ""]: ReadonlyArray<string>) =>
        Effect.flatMap(
          attempt(() => store.documentDetail(id)),
          (document) => jsonResponse({ document }),
        ),
    ],
    [
      DeviceRoute.revision,
      ([id = "", revision = ""]: ReadonlyArray<string>) =>
        revisionOf(store, id, revision).pipe(
          Effect.flatMap((number) => attempt(() => store.revisionView(id, number))),
          Effect.flatMap((view) => jsonResponse({ revision: view })),
        ),
    ],
    [
      DeviceRoute.sectionPng,
      ([id = "", revision = "", section = ""]: ReadonlyArray<string>) =>
        sectionPng(services, [id, Number(revision), section]),
    ],
    [
      /^\/v1\/device\/documents$/u,
      () =>
        Effect.flatMap(
          attempt(() =>
            store.listDocuments(
              Option.getOrUndefined(Option.fromNullOr(url.searchParams.get("sessionId"))),
            ),
          ),
          (documents) => jsonResponse({ documents }),
        ),
    ],
    [
      /^\/v1\/device\/projects$/u,
      () =>
        jsonResponse({
          projects: Arr.map(services.config.projects, (project) => ({
            key: project.key,
            label: project.label,
          })),
        }),
    ],
  ] as const;
};

const device = (services: Services, request: Request, url: URL) =>
  Effect.gen(function* () {
    const deviceId = yield* authenticate(services.store, request, "device");

    if (url.pathname === "/v1/device/prompts" && request.method === "POST") {
      return yield* createPrompt(services, request, deviceId);
    }

    if (request.method !== "GET") return yield* failWith(404, "not_found", "No such route");

    const route = Arr.findFirst(deviceReads(services, url), ([pattern]) =>
      pattern.test(url.pathname),
    );

    if (Option.isNone(route)) return yield* failWith(404, "not_found", "No such route");

    const [pattern, read] = route.value;

    const groups = Str.match(pattern)(url.pathname).pipe(
      Option.map((match) => Arr.drop(match, 1)),
      Option.getOrElse(() => []),
    );

    return yield* read(groups);
  });

const errorResponse = (cause: Cause.Cause<AppError>, request: Request) => {
  const error = cause.pipe(Cause.squash, toAppError);
  const internal = error.status >= 500;

  const logged = internal
    ? Effect.logError("manual: request failed", request.method, request.url, cause)
    : Effect.void;

  const body = {
    error: {
      code: error.code,
      message: error.message,
      details: internal ? undefined : error.details,
    },
  };

  return logged.pipe(
    Effect.andThen(jsonResponse(body, error.status)),
    Effect.orElseSucceed(() => emptyResponse(500)),
  );
};

export class ManualApi extends Context.Service<
  ManualApi,
  {
    /** Serves one request. Never fails: every error is an HTTP response. */
    readonly handle: (request: Request) => Effect.Effect<Response>;
  }
>()("manual/api/handler/ManualApi", {
  make: Effect.gen(function* () {
    const services: Services = {
      store: yield* Repository,
      dispatcher: yield* Dispatcher,
      mcp: yield* McpEndpoint,
      rasterizer: yield* Rasterizer,
      config: yield* ManualConfig,
    };

    const guard = yield* makePairingGuard;

    const route = (request: Request) => {
      const url = new URL(request.url);
      const path = url.pathname;

      if (path === "/v1/health" && request.method === "GET") {
        return jsonResponse({ ok: true, name: "manual", version: SERVER_VERSION });
      }

      if (path === "/v1/pair" && request.method === "POST")
        return pair(services.store, guard, request);

      if (path === "/mcp") return mcp(services, request);

      if (Str.startsWith("/v1/device/")(path)) return device(services, request, url);

      return failWith(404, "not_found", "No such route");
    };

    const handle = Effect.fn("ManualApi.handle")(function* (request: Request) {
      return yield* route(request).pipe(
        Effect.catchCause((cause) => errorResponse(cause, request)),
        Effect.ensuring(releaseUnread(request)),
      );
    });

    return { handle };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
