// The service's HTTP surface as a portable Web handler: a `Request` in, a `Response` out. The space
// Worker and the tests' Node adapter serve the same routes, limits, status codes and headers. The
// device routes (docs/PROTOCOL.md) and the MCP endpoint share one authentication model: a device
// token for the tablet, an agent token for MCP clients. Agent-host credentials never reach here.

import { Context, Effect, Layer, Option, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { Blobs, type StoredBlob, type UploadedImage } from "../core/blobs.ts";
import { ManualConfig } from "../core/config.ts";
import { AppError, attempt } from "../core/errors.ts";
import { type DocumentKind, LISTED_KINDS, Repository, type Store } from "../core/store.ts";
import { FileLinks, FILES_PATH } from "../files/links.ts";
import { PdfFiles } from "../files/pdfFiles.ts";
import { ReviewPdf } from "../files/reviewPdf.ts";
import { WebhookEvents } from "../mcp/events.ts";
import { Inbox, parseInboxCursor } from "../mcp/inbox.ts";
import { Era, eraOf, statusOf } from "../mcp/modern.ts";
import { McpEndpoint, readsImages, type RpcResponse, SERVER_VERSION } from "../mcp/server.ts";
import {
  DeviceRoute,
  LIMITS,
  PairRequest,
  PLUGIN_VERSION_HEADER,
  PromptMeta,
} from "../protocol/device.ts";
import { Rasterizer } from "../render/rasterizer.ts";
import { sectionPng } from "../render/sectionImages.ts";
import { expireReviews, reviewRoute } from "./reviews.ts";
import { imagePart, inkPart, metaPart, requiredImage, uploadForm } from "./uploads.ts";
import {
  bearerToken,
  emptyResponse,
  errorResponse,
  failWith,
  jsonResponse,
  NOSNIFF,
  readJson,
  releaseUnread,
} from "./web.ts";

const IMMUTABLE = "private, max-age=31536000, immutable";

const LOOPBACK_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/u;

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

/**
 * Runs the MCP calls that hold images in memory (reading notes with their images). A host with a
 * small isolate lets one through at a time, as it does its device routes with images; without one,
 * they run like any other call.
 */
export class HeavyWork extends Context.Service<
  HeavyWork,
  {
    readonly run: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | AppError, R>;
  }
>()("manual/api/handler/HeavyWork") {}

/** The plugin version a tablet reports, as it sent it (the store keeps only well-formed ones). */
const reportedPluginVersion = (request: Request) =>
  Option.fromNullOr(request.headers.get(PLUGIN_VERSION_HEADER));

/**
 * The document kinds a device asked for with `kinds=plan,pdf` (any order). Without it, plans only:
 * a plugin that predates PDF documents never sees one.
 */
const kindsOf = (url: URL): ReadonlyArray<DocumentKind> => {
  const asked = Str.split(",")(url.searchParams.get("kinds") ?? "");
  const kinds = Arr.filter(LISTED_KINDS, (kind) => Arr.contains(asked, kind));

  return kinds.length === 0 ? ["plan"] : kinds;
};

interface Services {
  readonly heavy: (typeof HeavyWork)["Service"]["run"];
  readonly store: Store;
  readonly blobs: (typeof Blobs)["Service"];
  readonly mcp: (typeof McpEndpoint)["Service"];
  readonly inbox: (typeof Inbox)["Service"];
  readonly events: (typeof WebhookEvents)["Service"];
  readonly rasterizer: (typeof Rasterizer)["Service"];
  readonly config: (typeof ManualConfig)["Service"];
  readonly files: (typeof FileLinks)["Service"];
  readonly reviewPdf: (typeof ReviewPdf)["Service"];
  readonly pdfFiles: (typeof PdfFiles)["Service"];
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
    const form = yield* uploadForm(request, "meta, image[, page, ink]");
    const meta = yield* metaPart(form, PromptMeta, "invalid_meta");
    const ink = yield* inkPart(form);
    const image = yield* requiredImage(form);
    const page = yield* imagePart(form, "page");

    const result = yield* storePrompt(services, {
      deviceId,
      meta,
      ink,
      image,
      page,
    });

    if (!result.replayed) {
      yield* services.inbox.changed;
      yield* services.events.wake;
    }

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

/** Pairs a tablet; the store throttles failed attempts (src/core/store.ts, PAIRING_*). */
const pair = (services: Services, request: Request) =>
  Effect.gen(function* () {
    const { store } = services;

    if (yield* attempt(() => store.pairingLocked())) {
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

    const paired = yield* attempt(() =>
      store.redeemPairingCode(input.code, input.deviceName, reportedPluginVersion(request)),
    ).pipe(
      Effect.tapError((error) =>
        error.code === "invalid_pairing_code" ? attempt(() => store.pairingFailed()) : Effect.void,
      ),
    );

    yield* services.events.wake;

    return yield* jsonResponse(
      { deviceId: paired.deviceId, token: paired.token, tokenType: "Bearer" },
      201,
    );
  });

/** Refuses an MCP request from a browser page that may not call this service. */
const admitOrigin = (services: Services, request: Request) => {
  const origin = Option.fromNullOr(request.headers.get("origin"));

  const allowed = Option.match(origin, {
    onNone: () => true,
    onSome: (value) =>
      Option.contains(services.config.publicBaseUrl, value) || LOOPBACK_ORIGIN.test(value),
  });

  return allowed ? Effect.void : failWith(403, "origin_not_allowed", "Origin not allowed");
};

/**
 * The agent behind an MCP request, from a page (if a browser sent it) that may call this service:
 * authenticated here, or already by a trusted gateway in front.
 */
const admittedAgent = (
  services: Services,
  request: Request,
  preAuthenticatedAgent: Option.Option<string>,
) =>
  Effect.andThen(
    admitOrigin(services, request),
    Option.match(preAuthenticatedAgent, {
      onNone: () => authenticate(services.store, request, "agent"),
      onSome: (agentId) => Effect.succeed(agentId),
    }),
  );

/** A client opts in to events with this header on every request: `Manual-Events: inbox`. */
const wantsEvents = (request: Request) => request.headers.get("manual-events") === "inbox";

const SESSION_HEADER = "mcp-session-id";

const Initialize = Schema.Struct({ method: Schema.Literal("initialize") });

/**
 * The answer to a modern (2026-07-28) request, stateless whatever Manual-Events or Mcp-Session-Id it
 * carries (src/mcp/modern.ts); none for a legacy one, which is served as before.
 */
const modernMcp = (services: Services, request: Request, agentId: string, body: Schema.Json) => {
  const baseUrl = new URL(request.url).origin;

  return Era.$match(eraOf(request.headers, body), {
    Legacy: () => Option.none(),
    Refused: ({ answer, status }) => Option.some(jsonResponse(answer, status)),
    Modern: () => {
      const answer = Effect.flatMap(
        services.mcp.handleModern({ agentId, body, baseUrl }),
        Option.match({
          onNone: () => Effect.succeed(emptyResponse(202)),
          onSome: (value) => jsonResponse(value, statusOf(value)),
        }),
      );

      return Option.some(readsImages(body) ? services.heavy(answer) : answer);
    },
  });
};

/** What an SSE stream resumes from: the id of the last event received, when it is one of ours. */
const lastEvent = (request: Request) =>
  parseInboxCursor(Option.fromNullOr(request.headers.get("last-event-id")));

/** An answer as HTTP; none is a notification's (202). */
const mcpResponse = Option.match({
  onNone: () => Effect.succeed(emptyResponse(202)),
  onSome: (value: RpcResponse<unknown>) => jsonResponse(value),
});

/** The MCP endpoint with a session, for a client that asked for events. */
const eventfulMcp = (
  services: Services,
  request: Request,
  preAuthenticatedAgent: Option.Option<string>,
) =>
  Effect.gen(function* () {
    const { inbox } = services;

    const agentId = yield* admittedAgent(services, request, preAuthenticatedAgent);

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
      const modern = modernMcp(services, request, agentId, body);

      if (Option.isSome(modern)) return yield* modern.value;

      const starting = Schema.is(Initialize)(body);
      const id = yield* starting ? inbox.start(agentId) : session;
      const baseUrl = new URL(request.url).origin;

      const answer = Effect.flatMap(
        services.mcp.handle({ agentId, body, baseUrl, session: id }),
        mcpResponse,
      );

      const response = yield* readsImages(body) ? services.heavy(answer) : answer;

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

const mcp = (
  services: Services,
  request: Request,
  preAuthenticatedAgent: Option.Option<string> = Option.none(),
) =>
  Effect.gen(function* () {
    if (wantsEvents(request)) return yield* eventfulMcp(services, request, preAuthenticatedAgent);

    if (request.method !== "POST") {
      const response = yield* jsonResponse(
        { error: { code: "method_not_allowed", message: "Use POST" } },
        405,
      );

      response.headers.set("Allow", "POST");

      return response;
    }

    const agentId = yield* admittedAgent(services, request, preAuthenticatedAgent);

    const body = yield* readJson(request, LIMITS.jsonBytes);
    const modern = modernMcp(services, request, agentId, body);

    if (Option.isSome(modern)) return yield* modern.value;

    const baseUrl = new URL(request.url).origin;
    const answer = Effect.flatMap(services.mcp.handle({ agentId, body, baseUrl }), mcpResponse);

    return yield* readsImages(body) ? services.heavy(answer) : answer;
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
          attempt(() => store.sessionView(id, kindsOf(url))),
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
        Effect.map(sectionPng(services, [id, Number(revision), section]), (png) =>
          bytesResponse(png, "image/png"),
        ),
    ],
    [
      /^\/v1\/device\/documents$/u,
      () =>
        Effect.flatMap(
          attempt(() =>
            store.listDocuments(
              Option.getOrUndefined(Option.fromNullOr(url.searchParams.get("sessionId"))),
              kindsOf(url),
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

    yield* attempt(() =>
      services.store.notePluginVersion(deviceId, reportedPluginVersion(request)),
    );

    if (url.pathname === "/v1/device/prompts" && request.method === "POST") {
      return yield* createPrompt(services, request, deviceId);
    }

    const review = reviewRoute(services, request, url, deviceId);

    if (Option.isSome(review)) return yield* review.value;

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

const makeServices = Effect.gen(function* () {
  const heavyWork = yield* Effect.serviceOption(HeavyWork);

  const services: Services = {
    heavy: (effect) => (Option.isSome(heavyWork) ? heavyWork.value.run(effect) : effect),
    store: yield* Repository,
    blobs: yield* Blobs,
    mcp: yield* McpEndpoint,
    inbox: yield* Inbox,
    events: yield* WebhookEvents,
    rasterizer: yield* Rasterizer,
    config: yield* ManualConfig,
    files: yield* FileLinks,
    reviewPdf: yield* ReviewPdf,
    pdfFiles: yield* PdfFiles,
  };

  return services;
});

export class ManualApi extends Context.Service<
  ManualApi,
  {
    /** Serves one request. Never fails: every error is an HTTP response. */
    readonly handle: (request: Request) => Effect.Effect<Response>;
  }
>()("manual/api/handler/ManualApi", {
  make: Effect.gen(function* () {
    const services = yield* makeServices;

    // Reviews given up while nobody asked: without this, only a tablet's next request ends them.
    yield* expireReviews(services).pipe(
      Effect.catch((error) => Effect.logWarning("manual: reviews not expired", error)),
    );

    const route = (request: Request) => {
      const url = new URL(request.url);
      const path = url.pathname;

      if (path === "/v1/health" && request.method === "GET") {
        return jsonResponse({ ok: true, name: "manual", version: SERVER_VERSION });
      }

      if (path === "/v1/pair" && request.method === "POST") return pair(services, request);

      if (path === "/mcp") return mcp(services, request);

      if (Str.startsWith("/v1/device/")(path)) return device(services, request, url);

      if (Str.startsWith(FILES_PATH)(path)) {
        const token = Str.slice(FILES_PATH.length)(path);

        // A PDF sent through a link may record events (document.updated): deliver them now.
        return Str.includes("/")(token)
          ? failWith(404, "not_found", "No such route")
          : services.files
              .handle(request, token)
              .pipe(
                Effect.tap((response) =>
                  request.method !== "GET" && response.ok ? services.events.wake : Effect.void,
                ),
              );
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

/**
 * `/mcp` for an agent a trusted gateway already verified, such as the Cloudflare Gateway's OAuth
 * check in front of a Space Durable Object. Shares the services `ManualApi` uses.
 */
export class AgentMcpApi extends Context.Service<
  AgentMcpApi,
  {
    /** Serves one `/mcp` request as `agentId`. Never fails: every error is an HTTP response. */
    readonly handle: (request: Request, agentId: string) => Effect.Effect<Response>;
  }
>()("manual/api/handler/AgentMcpApi", {
  make: Effect.gen(function* () {
    const services = yield* makeServices;

    const handle = Effect.fn("AgentMcpApi.handle")(function* (request: Request, agentId: string) {
      return yield* mcp(services, request, Option.some(agentId)).pipe(
        Effect.catchCause((cause) => errorResponse(cause, request)),
        Effect.ensuring(releaseUnread(request)),
      );
    });

    return { handle };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
