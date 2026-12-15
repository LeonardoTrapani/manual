// The connector's routes (src/protocol/connector.ts), served only by a Manual Cloud space: a Manual
// with a host of its own has no connector to serve. The credential opens these routes and no other,
// and no other credential opens them.

import { Context, Effect, Layer, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { ManualConfig } from "../core/config.ts";
import { ConnectorFeed } from "../core/connectorFeed.ts";
import { AppError } from "../core/errors.ts";
import {
  Claim,
  CONNECTOR_PATH,
  DeliveryId,
  Fence,
  FENCE_HEADER,
  INSTALLATION_HEADER,
  InstallationId,
  PermitRequest,
  RecoverRequest,
  Report,
  SessionId,
} from "../protocol/connector.ts";
import {
  bearerToken,
  errorResponse,
  failWith,
  jsonResponse,
  readJson,
  releaseUnread,
} from "./web.ts";

const BODY_BYTES = 4 * 1024;

const invalid = (cause: { readonly message: string }) =>
  new AppError({ status: 422, code: "invalid_request", message: cause.message, cause });

const bodyOf = <S extends Schema.Top & Schema.Decoder<unknown>>(request: Request, schema: S) =>
  Effect.flatMap(readJson(request, BODY_BYTES), (body) =>
    Effect.mapError(Schema.decodeEffect(schema)(body), invalid),
  );

const valid = <S extends Schema.Top & Schema.Decoder<unknown>>(schema: S, text: string) =>
  Effect.mapError(Schema.decodeEffect(schema)(text), invalid);

const Cursor = Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));

const header = (request: Request, name: string) => request.headers.get(name) ?? "";

const noRoute = failWith(404, "not_found", "No such route");

const makeApi = (space: string) =>
  Effect.gen(function* () {
    const feed = yield* ConnectorFeed;
    const { projects } = yield* ManualConfig;

    const connectorOf = Effect.fnUntraced(function* (request: Request) {
      const token = bearerToken(request);
      const id = yield* Effect.transposeOption(Option.map(token, feed.authenticate));

      return yield* Option.match(Option.flatten(id), {
        onNone: () => failWith(401, "unauthorized", "A valid connector token is required"),
        onSome: (found) => Effect.succeed(found),
      });
    });

    const claim = Effect.fnUntraced(function* (request: Request, connectorId: string) {
      const wanted = yield* bodyOf(request, Claim);

      yield* feed.claim(connectorId, wanted);

      return yield* jsonResponse({ space, projects: Arr.map(projects, ({ key }) => ({ key })) });
    });

    const worker = Effect.fnUntraced(function* (request: Request, connectorId: string) {
      const installation = yield* valid(InstallationId, header(request, INSTALLATION_HEADER));
      const fence = yield* valid(Fence, header(request, FENCE_HEADER));

      return feed.worker(connectorId, installation, fence);
    });

    const onDelivery = Effect.fnUntraced(function* (
      request: Request,
      connectorId: string,
      [rawId = "", ...rest]: ReadonlyArray<string>,
    ) {
      const id = yield* valid(DeliveryId, rawId);
      const queue = yield* worker(request, connectorId);
      const action = Arr.join(rest, "/");

      if (action === "permit") {
        const { replay } = yield* bodyOf(request, PermitRequest);

        return yield* Effect.flatMap(queue.permit(id, replay), jsonResponse);
      }

      if (action === "report") {
        const report = yield* bodyOf(request, Report);

        yield* queue.report(id, report);

        return yield* jsonResponse({ ok: true });
      }

      return yield* noRoute;
    });

    const onSession = Effect.fnUntraced(function* (
      request: Request,
      connectorId: string,
      [rawId = "", ...rest]: ReadonlyArray<string>,
    ) {
      const id = yield* valid(SessionId, rawId);
      const queue = yield* worker(request, connectorId);
      const action = Arr.join(rest, "/");

      if (request.method === "GET" && rest.length === 0) {
        return yield* Effect.flatMap(queue.session(id), jsonResponse);
      }

      if (request.method === "POST" && action === "recover") {
        const { linked } = yield* bodyOf(request, RecoverRequest);

        return yield* Effect.flatMap(queue.recover(id, linked), jsonResponse);
      }

      return yield* noRoute;
    });

    const page = Effect.fnUntraced(function* (request: Request, connectorId: string, url: URL) {
      const after = yield* valid(Cursor, url.searchParams.get("after") ?? "0");
      const queue = yield* worker(request, connectorId);

      return yield* Effect.flatMap(queue.page(after), jsonResponse);
    });

    const route = Effect.fnUntraced(function* (request: Request) {
      const url = new URL(request.url);
      const connectorId = yield* connectorOf(request);

      const [collection = "", ...rest] = Str.split("/")(
        Str.slice(CONNECTOR_PATH.length)(url.pathname),
      );

      switch (`${request.method} ${collection}`) {
        case "POST claim":
          return yield* rest.length === 0 ? claim(request, connectorId) : noRoute;
        case "GET deliveries":
          return yield* rest.length === 0 ? page(request, connectorId, url) : noRoute;
        case "POST deliveries":
          return yield* onDelivery(request, connectorId, rest);
        case "GET sessions":
        case "POST sessions":
          return yield* onSession(request, connectorId, rest);
        default:
          return yield* noRoute;
      }
    });

    const handle = Effect.fn("ConnectorApi.handle")((request: Request) =>
      route(request).pipe(
        Effect.catchCause((cause) => errorResponse(cause, request)),
        Effect.ensuring(releaseUnread(request)),
      ),
    );

    return { handle };
  });

export class ConnectorApi extends Context.Service<
  ConnectorApi,
  {
    /** Never fails: every error is an HTTP response. */
    readonly handle: (request: Request) => Effect.Effect<Response>;
  }
>()("manual/api/connector/ConnectorApi") {
  static readonly make = makeApi;

  /** The routes of the space `space`. */
  static readonly layer = (space: string) => Layer.effect(this, this.make(space));
}
