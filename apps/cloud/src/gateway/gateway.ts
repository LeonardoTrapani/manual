// The one public door. Serves Better Auth + MCP OAuth discovery/pages, validates Better Auth JWTs
// on `/mcp`, forwards routed static agent, device and file credentials to their Space Durable
// Object, and serves operator administration under `/v1/admin/`.

import { Context, Effect, Layer, Option, Schema } from "effect";
import * as Str from "effect/String";
import {
  bearerToken,
  errorResponse,
  failWith,
  jsonResponse,
  readJson,
  releaseUnread,
} from "manual/src/api/web.ts";
import { AppError } from "manual/src/core/errors.ts";
import { jsonText } from "manual/src/core/json.ts";
import { FILES_PATH } from "manual/src/files/links.ts";
import { SERVER_VERSION } from "manual/src/mcp/server.ts";
import { LIMITS, PairRequest, PLUGIN_VERSION_HEADER } from "manual/src/protocol/device.ts";

import { GatewayConfig, LOOPBACK_HOSTS } from "../config.ts";
import { INTERNAL_AGENT_HEADER } from "../space/contract.ts";
import { parsePairingCode, parseToken, routedToken, type SpaceId } from "../spaceId.ts";
import { AuthPages } from "./authPages.ts";
import { AuthService } from "./betterAuth.ts";
import { faviconResponse } from "./favicon.ts";
import { Operator, OPERATOR_PATH } from "./operator.ts";
import { CONNECTOR_PATH, refuseConnector } from "./removed.ts";
import { Spaces } from "./spaces.ts";

/** What a space answers to `POST /v1/pair`. */
const Paired = Schema.Struct({
  deviceId: Schema.String,
  token: Schema.String,
  tokenType: Schema.Literal("Bearer"),
});

/** Device API routes served on any HTTPS host (including a legacy workers.dev alias). */
const DEVICE_PATH = "/v1/device/";

const AUTH_API_PREFIX = "/api/auth";

/** The only credentials `/mcp` routes to a space without Better Auth: static agent tokens. */
const STATIC_AGENT_TOKEN_PREFIX = "mnl_agt_";

const WELL_KNOWN_PREFIX = "/.well-known/";

const isLoopbackWorker = (workerUrl: Option.Option<string>): boolean =>
  Option.exists(workerUrl, (raw) => {
    if (!URL.canParse(raw)) return false;

    const url = new URL(raw);

    return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  });

/** Refused, not redirected: a client that keeps sending its token in clear text must be noticed. */
const plainHttp = failWith(403, "https_required", "Use https://");

const invalidCode = failWith(
  401,
  "invalid_pairing_code",
  "Pairing code is invalid, used or expired",
);

const badAnswer = (cause: unknown) =>
  new AppError({ status: 502, code: "bad_space_answer", message: "Unexpected answer", cause });

const pairRequest = (request: Request) =>
  Effect.flatMap(readJson(request, LIMITS.pairBytes), (body) =>
    Schema.decodeUnknownEffect(PairRequest)(body).pipe(
      Effect.mapError(
        (cause) =>
          new AppError({
            status: 422,
            code: "invalid_pairing_request",
            message: "Body must be {code, deviceName}",
            cause,
          }),
      ),
    ),
  );

/** The device's token, marked with the space that issued it. */
const routedAnswer = (response: Response, space: SpaceId) =>
  Effect.gen(function* () {
    const body = yield* Effect.tryPromise({ try: () => response.json(), catch: badAnswer });
    const paired = yield* Effect.mapError(Schema.decodeUnknownEffect(Paired)(body), badAnswer);

    return yield* jsonResponse({ ...paired, token: routedToken(paired.token, space) }, 201);
  });

const withMcpChallenge = (response: Response, resourceMetadataUrl: string): Response => {
  if (response.status !== 401) return response;

  const headers = new Headers(response.headers);

  if (!headers.has("WWW-Authenticate")) {
    headers.set("WWW-Authenticate", `Bearer resource_metadata="${resourceMetadataUrl}"`);
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

const stripInternalHeaders = (headers: Headers): Headers => {
  headers.delete(INTERNAL_AGENT_HEADER);

  return headers;
};

export class Gateway extends Context.Service<
  Gateway,
  {
    /** Never fails: every error is an HTTP response. */
    readonly handle: (
      request: Request,
      workerUrl?: Option.Option<string>,
    ) => Effect.Effect<Response, never, AuthService>;
  }
>()("@manual/cloud/gateway/gateway", {
  make: Effect.gen(function* () {
    const spaces = yield* Spaces;
    const operator = yield* Operator;
    const pages = yield* AuthPages;

    const pair = (request: Request) =>
      Effect.gen(function* () {
        const { code, deviceName } = yield* pairRequest(request);
        const routed = parsePairingCode(code);

        if (Option.isNone(routed)) return yield* invalidCode;

        const { secret, space } = routed.value;
        const body = yield* jsonText({ code: secret, deviceName });
        // The new body carries only the code of the space; the plugin's version goes with it, so
        // setup knows a current plugin from its first request.
        const headers = new Headers();
        const version = request.headers.get(PLUGIN_VERSION_HEADER);

        if (version !== null) headers.set(PLUGIN_VERSION_HEADER, version);

        const inner = new Request(request.url, { method: "POST", body, headers });
        const response = yield* spaces.fetch(space, inner);

        return response.status === 201 ? yield* routedAnswer(response, space) : response;
      });

    const forward = (request: Request) =>
      Option.match(Option.flatMap(bearerToken(request), parseToken), {
        onNone: () => failWith(401, "unauthorized", "A valid token is required"),
        onSome: ({ secret, space }) => {
          const headers = stripInternalHeaders(new Headers(request.headers));

          headers.set("authorization", `Bearer ${secret}`);

          return spaces.fetch(space, new Request(request, { headers }));
        },
      });

    const forwardFile = (request: Request, pathname: string) => {
      const raw = Str.slice(FILES_PATH.length)(pathname);

      if (raw.length === 0 || Str.includes("/")(raw)) {
        return failWith(404, "not_found", "No such route");
      }

      return Option.match(parseToken(raw), {
        onNone: () => failWith(401, "unauthorized", "A valid file link is required"),
        onSome: ({ secret, space }) => {
          const target = new URL(request.url);

          target.pathname = `${FILES_PATH}${secret}`;

          const headers = stripInternalHeaders(new Headers(request.headers));

          return spaces.fetch(space, new Request(target, new Request(request, { headers })));
        },
      });
    };

    const mcp = (request: Request, workerUrl: Option.Option<string>) =>
      Effect.gen(function* () {
        const info = yield* pages.publicInfo(request, workerUrl);

        // Routed static agent tokens (`mnl_agt_….<spaceId>`) bypass Better Auth and go directly
        // to their Space Durable Object. Every other bearer, a token of the retired OAuth server
        // included, is Better Auth's to verify.
        const routed = Option.filter(
          Option.flatMap(bearerToken(request), parseToken),
          ({ secret }) => Str.startsWith(STATIC_AGENT_TOKEN_PREFIX)(secret),
        );

        if (Option.isSome(routed)) {
          const { secret, space } = routed.value;
          const headers = stripInternalHeaders(new Headers(request.headers));

          headers.set("authorization", `Bearer ${secret}`);

          const response = yield* spaces.fetch(space, new Request(request, { headers }));

          return withMcpChallenge(response, info.resourceMetadataUrl);
        }

        const auth = yield* AuthService;
        const verified = yield* auth.verifyMcpRequest(request);

        if (verified.kind === "challenge") {
          return withMcpChallenge(verified.response, info.resourceMetadataUrl);
        }

        const { grant, spaceId, userName } = verified;

        yield* spaces.ensureProvisioned(spaceId, Str.trim(userName) || "Personal");
        yield* spaces.ensureOAuthGrant(spaceId, {
          id: grant.consentId,
          clientId: grant.clientId,
          clientName: grant.clientName,
          scope: grant.scopes,
          resource: info.resourceUrl,
        });

        const headers = stripInternalHeaders(new Headers(request.headers));

        headers.delete("authorization");
        headers.set(INTERNAL_AGENT_HEADER, grant.consentId);

        const response = yield* spaces.fetch(spaceId, new Request(request, { headers }));

        return withMcpChallenge(response, info.resourceMetadataUrl);
      });

    const route = Effect.fn("Gateway.route")(function* (
      request: Request,
      workerUrl: Option.Option<string>,
    ) {
      const { hostname, origin, pathname, protocol, search } = new URL(request.url);

      if (protocol !== "https:" && !LOOPBACK_HOSTS.has(hostname)) return yield* plainHttp;

      if (pathname === "/v1/health" && request.method === "GET") {
        return yield* jsonResponse({ ok: true, name: "manual", version: SERVER_VERSION });
      }

      if (pathname === "/v1/pair" && request.method === "POST") return yield* pair(request);

      if (Str.startsWith(FILES_PATH)(pathname)) return yield* forwardFile(request, pathname);

      if (Str.startsWith(DEVICE_PATH)(pathname)) return yield* forward(request);

      if (!LOOPBACK_HOSTS.has(hostname) && !isLoopbackWorker(workerUrl)) {
        const info = yield* pages.publicInfo(request, workerUrl);

        if (!info.isLoopback && hostname !== info.hostname) {
          return new Response(null, {
            status: 308,
            headers: { location: `${info.origin}${pathname}${search}` },
          });
        }
      }

      if (
        (pathname === "/favicon.svg" || pathname === "/favicon.ico") &&
        (request.method === "GET" || request.method === "HEAD")
      ) {
        return faviconResponse(pathname, request.method);
      }

      if (pathname === "/mcp") return yield* mcp(request, workerUrl);

      if (Str.startsWith(CONNECTOR_PATH)(pathname)) {
        return yield* refuseConnector(origin);
      }

      if (Str.startsWith(OPERATOR_PATH)(pathname)) return yield* operator.handle(request);

      if (
        pathname === AUTH_API_PREFIX ||
        Str.startsWith(`${AUTH_API_PREFIX}/`)(pathname) ||
        Str.startsWith(WELL_KNOWN_PREFIX)(pathname)
      ) {
        const auth = yield* AuthService;

        return yield* auth.handleAuth(request);
      }

      const pageResponse = yield* pages.handle(request, workerUrl);

      if (Option.isSome(pageResponse)) return pageResponse.value;

      return yield* failWith(404, "not_found", "No such route");
    });

    const handle = Effect.fn("Gateway.handle")(
      (request: Request, workerUrl: Option.Option<string> = Option.none()) =>
        route(request, workerUrl).pipe(
          Effect.catchCause((cause) => errorResponse(cause, request)),
          Effect.ensuring(releaseUnread(request)),
        ),
    );

    return { handle };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(
      Layer.merge(Operator.layer, AuthPages.layer.pipe(Layer.provide(GatewayConfig.layer))),
    ),
  );
}
