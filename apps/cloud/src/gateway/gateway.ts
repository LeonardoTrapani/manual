// The one public door. It keeps no data and decides no access: it finds the space a credential names
// and hands the request over, with the credential as that space issued it.

import { Context, Effect, Layer, Option, Schema } from "effect";
import * as Arr from "effect/Array";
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
import { CONNECTOR_PATH } from "manual/src/protocol/connector.ts";
import { LIMITS, PairRequest } from "manual/src/protocol/device.ts";

import { parsePairingCode, parseToken, routedToken, type SpaceId } from "../spaceId.ts";
import { Operator, OPERATOR_PATH } from "./operator.ts";
import { Spaces } from "./spaces.ts";

/** What a space answers to `POST /v1/pair`. */
const Paired = Schema.Struct({
  deviceId: Schema.String,
  token: Schema.String,
  tokenType: Schema.Literal("Bearer"),
});

/** Where `alchemy dev` serves the Worker. Cloudflare never routes a request for these names. */
const LOOPBACK: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"]);

/** Routes of a space, besides its MCP endpoint. */
const FORWARDED = ["/v1/device/", CONNECTOR_PATH];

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

export class Gateway extends Context.Service<
  Gateway,
  {
    /** Never fails: every error is an HTTP response. */
    readonly handle: (request: Request) => Effect.Effect<Response>;
  }
>()("@manual/cloud/gateway/gateway", {
  make: Effect.gen(function* () {
    const spaces = yield* Spaces;
    const operator = yield* Operator;

    const pair = (request: Request) =>
      Effect.gen(function* () {
        const { code, deviceName } = yield* pairRequest(request);
        const routed = parsePairingCode(code);

        if (Option.isNone(routed)) return yield* invalidCode;

        const { secret, space } = routed.value;
        const body = yield* jsonText({ code: secret, deviceName });
        const inner = new Request(request.url, { method: "POST", body });
        const response = yield* spaces.fetch(space, inner);

        return response.status === 201 ? yield* routedAnswer(response, space) : response;
      });

    const forward = (request: Request) =>
      Option.match(Option.flatMap(bearerToken(request), parseToken), {
        onNone: () => failWith(401, "unauthorized", "A valid token is required"),
        onSome: ({ secret, space }) => {
          const headers = new Headers(request.headers);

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

          return spaces.fetch(space, new Request(target, request));
        },
      });
    };

    const route = (request: Request) => {
      const { hostname, pathname, protocol } = new URL(request.url);

      if (protocol !== "https:" && !LOOPBACK.has(hostname)) return plainHttp;

      if (pathname === "/v1/health" && request.method === "GET") {
        return jsonResponse({ ok: true, name: "manual", version: SERVER_VERSION });
      }

      if (pathname === "/v1/pair" && request.method === "POST") return pair(request);

      if (Str.startsWith(FILES_PATH)(pathname)) return forwardFile(request, pathname);

      if (
        pathname === "/mcp" ||
        Arr.some(FORWARDED, (prefix) => Str.startsWith(prefix)(pathname))
      ) {
        return forward(request);
      }

      if (Str.startsWith(OPERATOR_PATH)(pathname)) return operator.handle(request);

      return failWith(404, "not_found", "No such route");
    };

    const handle = Effect.fn("Gateway.handle")((request: Request) =>
      route(request).pipe(
        Effect.catchCause((cause) => errorResponse(cause, request)),
        Effect.ensuring(releaseUnread(request)),
      ),
    );

    return { handle };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Operator.layer));
}
