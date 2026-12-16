// The service's HTTP surface as a portable Web handler: a `Request` in, a `Response` out. The Node
// adapter (src/http.ts) and a Worker serve the same routes, limits, status codes and headers. The
// device routes (docs/PROTOCOL.md) and the MCP endpoint share one authentication model: a device
// token for the tablet, an agent token for MCP clients. Agent-host credentials never reach here.

import {
  Clock,
  Context,
  Effect,
  Layer,
  Option,
  Predicate,
  Ref,
  Result,
  Schema,
  Stream,
} from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { Blobs, uploadedImage, type StoredBlob, type UploadedImage } from "../core/blobs.ts";
import { ManualConfig } from "../core/config.ts";
import { Dispatcher } from "../core/dispatcher.ts";
import { parseBody, typefaceOf } from "../core/document.ts";
import { AppError, attempt } from "../core/errors.ts";
import { parseJson } from "../core/json.ts";
import { Repository, type Store } from "../core/store.ts";
import { FileLinks, FILES_PATH } from "../files/links.ts";
import { WebhookEvents } from "../mcp/events.ts";
import { Inbox } from "../mcp/inbox.ts";
import { McpEndpoint, SERVER_VERSION } from "../mcp/server.ts";
import { DeviceRoute, LIMITS, PairRequest, PromptMeta } from "../protocol/device.ts";
import { pngInfo } from "../render/png.ts";
import { Rasterizer } from "../render/rasterizer.ts";
import {
  bearerToken,
  emptyResponse,
  errorResponse,
  failWith,
  jsonResponse,
  NOSNIFF,
  readBody,
  readJson,
  releaseUnread,
  unreadable,
} from "./web.ts";

const IMMUTABLE = "private, max-age=31536000, immutable";

const LOOPBACK_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/u;

const PAIRING_WINDOW_MS = 10 * 60_000;

const PAIRING_MAX_FAILURES = 10;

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

    return Option.some(uploadedImage({ bytes, ...info.value }));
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
  readonly blobs: (typeof Blobs)["Service"];
  readonly dispatcher: (typeof Dispatcher)["Service"];
  readonly mcp: (typeof McpEndpoint)["Service"];
  readonly inbox: (typeof Inbox)["Service"];
  readonly events: (typeof WebhookEvents)["Service"];
  readonly rasterizer: (typeof Rasterizer)["Service"];
  readonly config: (typeof ManualConfig)["Service"];
  readonly files: (typeof FileLinks)["Service"];
}

/** A note as it was uploaded. */
type PromptUpload = Omit<Parameters<Store["createPrompt"]>[0], "image" | "page"> & {
  readonly image: UploadedImage;
  readonly page: Option.Option<UploadedImage>;
};

/**
 * Stores a note once: a retry is answered from its row, before any bytes are written again. The
 * images are staged first and the row commits them; whatever ends without a row leaves nothing.
 */
const storePrompt = ({ blobs, store }: Services, upload: PromptUpload) =>
  Effect.gen(function* () {
    const replayed = yield* attempt(() => Option.fromUndefinedOr(store.replayedPrompt(upload)));

    if (Option.isSome(replayed)) return replayed.value;

    const image = yield* blobs.stage(upload.image);
    const page = yield* Effect.transposeOption(Option.map(upload.page, blobs.stage));

    return yield* attempt(() => store.createPrompt({ ...upload, image, page }));
  }).pipe(Effect.scoped);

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

    const result = yield* storePrompt(services, {
      deviceId,
      meta,
      ink,
      image: image.value,
      page,
    });

    if (!result.replayed) {
      yield* services.inbox.changed;
      yield* services.events.wake;
    }

    if (result.wakeScheduled) yield* services.dispatcher.kick;

    return yield* jsonResponse(
      { prompt: result.prompt, replayed: result.replayed },
      result.replayed ? 200 : 202,
    );
  });

/** The stored image as a response, 404 when its bytes are gone. */
const storedImage = ({ blobs }: Services, blob: StoredBlob) =>
  Effect.flatMap(
    blobs.load(blob),
    Option.match({
      onNone: () => failWith(404, "not_found", "Image not found"),
      onSome: (bytes) => Effect.succeed(bytesResponse(bytes, blob.mime)),
    }),
  );

/** The bytes of every stored image a section embeds, by annotation. */
const embeddedImages = ({ blobs, store }: Services, body: string, sessionId: string) =>
  Effect.gen(function* () {
    const ids = Arr.filterMap(parseBody(body), (block) =>
      block.type === "image" ? Result.succeed(block.annotationId) : Result.failVoid,
    );

    const images = yield* Effect.forEach(
      Arr.dedupe(ids),
      (id) =>
        Effect.gen(function* () {
          const row = yield* attempt(() =>
            Option.fromUndefinedOr(store.annotationImage(id, sessionId)),
          );

          const bytes = yield* Effect.transposeOption(Option.map(row, blobs.load));

          return [id, Option.flatten(bytes)] as const;
        }),
      { concurrency: 1 },
    );

    return new Map(images);
  });

const cacheRender = ({ blobs, store }: Services, target: SectionTarget, png: Uint8Array) =>
  Option.match(pngInfo(png), {
    onNone: () => Effect.void,
    onSome: (info) =>
      blobs.stage(uploadedImage({ bytes: png, ...info })).pipe(
        Effect.flatMap((blob) => attempt(() => store.putRender(...target, blob))),
        Effect.scoped,
        // The render is already made: without its cache the next request draws it again.
        Effect.catch((error) => Effect.logWarning("manual: render not cached", error)),
      ),
  });

type SectionTarget = readonly [documentId: string, revision: number, sectionId: string];

const sectionPng = (services: Services, target: SectionTarget) =>
  Effect.gen(function* () {
    const [documentId, revision, sectionId] = target;
    const { blobs, store } = services;

    const row = yield* attempt(() => Option.fromUndefinedOr(store.getRender(...target)));

    const cached = yield* Effect.transposeOption(Option.map(row, blobs.load)).pipe(
      Effect.map(Option.flatten),
    );

    if (Option.isSome(cached)) return bytesResponse(cached.value, "image/png");

    const { doc, source } = yield* attempt(() => store.requireRevision(documentId, revision));
    const section = Arr.findFirst(source.sections, (candidate) => candidate.id === sectionId);

    if (Option.isNone(section)) return yield* failWith(404, "not_found", "Section not found");

    const images = yield* embeddedImages(services, section.value.body, doc.session_id);

    const png = yield* services.rasterizer.sectionPng({
      docTitle: source.title,
      documentId: doc.id,
      revision,
      typeface: typefaceOf(source),
      section: section.value,
      annotationImage: (id) =>
        Option.fromUndefinedOr(images.get(id)).pipe(Option.flatten, Option.getOrNull),
    });

    yield* cacheRender(services, target, png);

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

const pair = (services: Services, guard: PairingGuard, request: Request) =>
  Effect.gen(function* () {
    const { store } = services;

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

    yield* services.events.wake;

    return yield* jsonResponse(
      { deviceId: paired.deviceId, token: paired.token, tokenType: "Bearer" },
      201,
    );
  });

/** The agent behind an MCP request, whose page (if a browser sent it) may call this service. */
const admittedAgent = (services: Services, request: Request) => {
  const origin = Option.fromNullOr(request.headers.get("origin"));

  const allowed = Option.match(origin, {
    onNone: () => true,
    onSome: (value) =>
      Option.contains(services.config.publicBaseUrl, value) || LOOPBACK_ORIGIN.test(value),
  });

  return allowed
    ? authenticate(services.store, request, "agent")
    : failWith(403, "origin_not_allowed", "Origin not allowed");
};

/** A client opts in to events with this header on every request: `Manual-Events: inbox`. */
const wantsEvents = (request: Request) => request.headers.get("manual-events") === "inbox";

const SESSION_HEADER = "mcp-session-id";

const Initialize = Schema.Struct({ method: Schema.Literal("initialize") });

/** What an SSE stream resumes from: the id of the last event received, when it is one of ours. */
const lastEvent = (request: Request) =>
  Option.fromNullOr(request.headers.get("last-event-id")).pipe(
    Option.flatMap(Str.match(/^\d{1,15}$/u)),
    Option.match({ onNone: () => 0, onSome: ([id]) => Number(id) }),
  );

/** The MCP endpoint with a session, for a client that asked for events. */
const eventfulMcp = (services: Services, request: Request) =>
  Effect.gen(function* () {
    const { inbox } = services;
    const agentId = yield* admittedAgent(services, request);
    const named = Option.fromNullOr(request.headers.get(SESSION_HEADER));

    const session = Effect.gen(function* () {
      if (Option.isNone(named)) {
        return yield* failWith(
          400,
          "session_required",
          "Initialize first, then send Mcp-Session-Id",
        );
      }

      const known = yield* inbox.resume(agentId, named.value);

      return known
        ? named.value
        : yield* failWith(404, "session_not_found", "No such session: initialize again");
    });

    const rpc = Effect.gen(function* () {
      const body = yield* readJson(request, LIMITS.jsonBytes);
      const starting = Schema.is(Initialize)(body);
      const id = yield* starting ? inbox.start(agentId) : session;
      const baseUrl = new URL(request.url).origin;
      const answer = yield* services.mcp.handle({ agentId, body, baseUrl, session: id });

      const response = yield* Option.match(answer, {
        onNone: () => Effect.succeed(emptyResponse(202)),
        onSome: (value) => jsonResponse(value),
      });

      if (starting) response.headers.set(SESSION_HEADER, id);

      return response;
    });

    const stream = Effect.gen(function* () {
      const id = yield* session;

      const body = yield* Stream.toReadableStreamEffect(
        inbox.stream(agentId, id, lastEvent(request)),
      );

      return new Response(body, {
        headers: { ...NOSNIFF, "Content-Type": "text/event-stream", "Cache-Control": "no-store" },
      });
    });

    switch (request.method) {
      case "POST":
        return yield* rpc;
      case "GET":
        return yield* stream;
      case "DELETE":
        yield* Effect.flatMap(session, inbox.end);

        return emptyResponse(204);
      default:
        return yield* failWith(405, "method_not_allowed", "Use POST, GET or DELETE");
    }
  });

const mcp = (services: Services, request: Request) =>
  Effect.gen(function* () {
    if (wantsEvents(request)) return yield* eventfulMcp(services, request);

    if (request.method !== "POST") {
      const response = yield* jsonResponse(
        { error: { code: "method_not_allowed", message: "Use POST" } },
        405,
      );

      response.headers.set("Allow", "POST");

      return response;
    }

    const agentId = yield* admittedAgent(services, request);
    const body = yield* readJson(request, LIMITS.jsonBytes);
    const baseUrl = new URL(request.url).origin;
    const response = yield* services.mcp.handle({ agentId, body, baseUrl });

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
        Effect.flatMap(
          attempt(() => store.promptImage(id, which === "page" ? "page" : "image")),
          (blob) => storedImage(services, blob),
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
      blobs: yield* Blobs,
      dispatcher: yield* Dispatcher,
      mcp: yield* McpEndpoint,
      inbox: yield* Inbox,
      events: yield* WebhookEvents,
      rasterizer: yield* Rasterizer,
      config: yield* ManualConfig,
      files: yield* FileLinks,
    };

    const guard = yield* makePairingGuard;

    const route = (request: Request) => {
      const url = new URL(request.url);
      const path = url.pathname;

      if (path === "/v1/health" && request.method === "GET") {
        return jsonResponse({ ok: true, name: "manual", version: SERVER_VERSION });
      }

      if (path === "/v1/pair" && request.method === "POST") return pair(services, guard, request);

      if (path === "/mcp") return mcp(services, request);

      if (Str.startsWith("/v1/device/")(path)) return device(services, request, url);

      if (Str.startsWith(FILES_PATH)(path)) {
        const token = Str.slice(FILES_PATH.length)(path);

        return Str.includes("/")(token)
          ? failWith(404, "not_found", "No such route")
          : services.files.handle(request, token);
      }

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
