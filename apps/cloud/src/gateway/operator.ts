// The operator's routes: create, update, list and delete spaces; hand out and revoke credentials.
// The operator's token is not a credential of any space, so it opens none of the device or MCP
// routes.

import { Config, Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import * as Arr from "effect/Array";
import { Mac } from "effect/crypto";
import * as Rec from "effect/Record";
import {
  bearerToken,
  emptyResponse,
  failWith,
  jsonResponse,
  readJson,
} from "manual/src/api/web.ts";
import { AppError } from "manual/src/core/errors.ts";
import { sha256 } from "manual/src/core/ids.ts";

import { CredentialName, SpaceSettings } from "../settings.ts";
import { routedPairingCode, routedToken, SpaceId } from "../spaceId.ts";
import { AuthService } from "./betterAuth.ts";
import { revokeShadowGrant } from "./grantRevocation.ts";
import { Spaces } from "./spaces.ts";

export const OPERATOR_PATH = "/v1/admin/";

const BODY_BYTES = 64 * 1024;

const SPACE_ROUTE = /^\/v1\/admin\/spaces(?:\/([^/]+)(?:\/([a-z-]+)(?:\/([\w-]+))?)?)?$/u;

const DeleteSpaceBody = Schema.Struct({
  confirm: SpaceId,
});

/**
 * The SHA-256 of the operator's token, never the token: whoever reads the Worker's settings can not
 * act as the operator. A value that is not a digest stops the deploy.
 */
const operatorDigest = Config.schema(
  Schema.RedactedFromValue(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))),
  "MANUAL_OPERATOR_TOKEN_SHA256",
);

const decodeBody = <S extends Schema.Top & Schema.Decoder<unknown>>(request: Request, schema: S) =>
  Effect.flatMap(readJson(request, BODY_BYTES), (body) =>
    Schema.decodeEffect(schema)(body).pipe(
      Effect.mapError(
        (cause) =>
          new AppError({ status: 422, code: "invalid_body", message: cause.message, cause }),
      ),
    ),
  );

const utf8 = (text: string) => new TextEncoder().encode(text);

const noSpace = failWith(404, "space_not_found", "No such space");

const noRoute = failWith(404, "not_found", "No such route");

export class Operator extends Context.Service<
  Operator,
  { readonly handle: (request: Request) => Effect.Effect<Response, AppError, AuthService> }
>()("@manual/cloud/gateway/operator", {
  make: Effect.gen(function* () {
    const digest = yield* Effect.map(operatorDigest, (value) => value.pipe(Redacted.value, utf8));
    const spaces = yield* Spaces;

    const isOperator = (request: Request) =>
      Option.exists(bearerToken(request), (token) =>
        Mac.timingSafeEqual(utf8(sha256(token)), digest),
      );

    /** `METHOD collection` to what it does, for one space; `/` after it where an item is named. */
    const inSpace = (request: Request, space: SpaceId, item: string) => ({
      "PUT ": Effect.gen(function* () {
        const settings = yield* decodeBody(request, SpaceSettings);
        const found = yield* spaces.replaceSettings(space, settings);

        return found ? yield* jsonResponse({ space: { id: space, ...settings } }) : yield* noSpace;
      }),
      "DELETE ": Effect.gen(function* () {
        const { confirm } = yield* decodeBody(request, DeleteSpaceBody);

        if (confirm !== space) {
          return yield* failWith(
            422,
            "confirmation_mismatch",
            `Confirmation must match space id ${space}`,
          );
        }

        // Access goes first: if deleting the data then fails, nobody can reach what is left, and
        // the same command finishes it.
        const auth = yield* AuthService;
        const userDeleted = yield* auth.deleteUserForSpace(space);
        const spaceDeleted = yield* spaces.destroy(space);

        return spaceDeleted || userDeleted ? emptyResponse(204) : yield* noSpace;
      }),
      "POST pairing-codes": Effect.gen(function* () {
        const { code, expiresAt } = yield* spaces.createPairingCode(space);

        return yield* jsonResponse({ code: routedPairingCode(code, space), expiresAt }, 201);
      }),
      "POST agent-tokens": Effect.gen(function* () {
        const { name } = yield* decodeBody(request, CredentialName);
        const { id, token } = yield* spaces.createAgentToken(space, name);

        return yield* jsonResponse({ id, token: routedToken(token, space) }, 201);
      }),
      "POST connector-tokens": Effect.gen(function* () {
        const { name } = yield* decodeBody(request, CredentialName);
        const { id, token } = yield* spaces.createConnectorToken(space, name);

        return yield* jsonResponse({ id, token: routedToken(token, space) }, 201);
      }),
      "GET credentials": Effect.flatMap(spaces.listCredentials(space), (credentials) =>
        jsonResponse({ credentials }),
      ),
      "DELETE credentials/": Effect.gen(function* () {
        const auth = yield* AuthService;

        // An OAuth agent goes through the one complete revoke (shadow grant, then D1); anything
        // else is a static credential the space revokes alone.
        const revokedInAuth = yield* auth.revokeGrantBySpace(
          space,
          item,
          revokeShadowGrant(spaces, space),
        );

        const revoked = revokedInAuth || (yield* spaces.revokeCredential(space, item));

        return revoked
          ? emptyResponse(204)
          : yield* failWith(404, "credential_not_found", "No such active credential");
      }),
    });

    const collection = (request: Request) => {
      switch (request.method) {
        case "GET":
          return Effect.flatMap(spaces.list, (list) => jsonResponse({ spaces: list }));
        case "POST":
          return Effect.gen(function* () {
            const settings = yield* decodeBody(request, SpaceSettings);
            const id = yield* spaces.create(settings);

            return yield* jsonResponse({ space: { id, ...settings } }, 201);
          });
        default:
          return noRoute;
      }
    };

    const routeSpace = (request: Request, [, id, kind = "", item]: RegExpExecArray) => {
      if (id === undefined) return collection(request);

      const space = Schema.decodeOption(SpaceId)(id);

      if (Option.isNone(space)) return noSpace;

      const routes = inSpace(request, space.value, item ?? "");
      const wanted = `${request.method} ${kind}${item === undefined ? "" : "/"}`;

      return Arr.findFirst(Rec.toEntries(routes), ([name]) => name === wanted).pipe(
        Option.map(([, run]) => run),
        Option.getOrElse(() => noRoute),
      );
    };

    const handle = Effect.fn("Operator.handle")(function* (request: Request) {
      if (!isOperator(request)) {
        return yield* failWith(401, "unauthorized", "A valid operator token is required");
      }

      const { pathname } = new URL(request.url);

      return yield* Option.match(Option.fromNullOr(SPACE_ROUTE.exec(pathname)), {
        onNone: () => noRoute,
        onSome: (match) => routeSpace(request, match),
      });
    });

    return { handle };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
