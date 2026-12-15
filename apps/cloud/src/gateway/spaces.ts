// The spaces as the gateway sees them: one `fetch` per space for its devices and agents, and what the
// operator may do. Behind it are the two Durable Object classes of this Worker.

import { Cause, Context, Effect, Layer, Match, Option, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { AppError } from "manual/src/core/errors.ts";

import { type RegisteredSpace, Registry } from "../registry/contract.ts";
import type { SpaceSettings } from "../settings.ts";
import { Space, type SpaceOperations } from "../space/contract.ts";
import { newSpaceId, type SpaceId } from "../spaceId.ts";

/** The registry is one object. Its name must never change. */
const REGISTRY = "spaces";

/** An id is 30 random bits: one already taken is rare, and several in a row are not chance. */
const ID_ATTEMPTS = 3;

/** A failure as it arrives from a Durable Object: its fields, no longer its class. */
const Failure = Schema.Union([
  Schema.TaggedStruct("AppError", {
    status: Schema.Finite,
    code: Schema.String,
    message: Schema.String,
  }),
  Schema.TaggedStruct("SpaceMissing", {}),
]);

const decodeFailure = Schema.decodeUnknownOption(Failure);

const failureOf = Match.type<typeof Failure.Type>().pipe(
  Match.tag("AppError", ({ code, message, status }) => new AppError({ status, code, message })),
  Match.tag(
    "SpaceMissing",
    () => new AppError({ status: 404, code: "space_not_found", message: "No such space" }),
  ),
  Match.exhaustive,
);

/** What the object refused, or, when the call itself failed, a 503 the caller retries. */
const reached = <A, E, R>(call: Effect.Effect<A, E, R>) =>
  Effect.catchCause(call, (cause) =>
    Effect.fail(
      Option.match(cause.pipe(Cause.squash, decodeFailure), {
        onNone: () =>
          new AppError({
            status: 503,
            code: "space_unavailable",
            message: "The space could not be reached; try again shortly",
            cause,
          }),
        onSome: failureOf,
      }),
    ),
  );

const noFreeId = new AppError({
  status: 503,
  code: "no_free_space_id",
  message: "No free space id was found; try again",
});

type Answer<K extends keyof SpaceOperations> = Effect.Success<ReturnType<SpaceOperations[K]>>;

export class Spaces extends Context.Service<
  Spaces,
  {
    /** Hands a request to its space, which authenticates it. */
    readonly fetch: (space: SpaceId, request: Request) => Effect.Effect<Response, AppError>;
    readonly list: Effect.Effect<ReadonlyArray<RegisteredSpace>, AppError>;
    readonly create: (settings: SpaceSettings) => Effect.Effect<SpaceId, AppError>;
    /** False when there is no such space. */
    readonly replaceSettings: (
      space: SpaceId,
      settings: SpaceSettings,
    ) => Effect.Effect<boolean, AppError>;
    readonly createPairingCode: (
      space: SpaceId,
    ) => Effect.Effect<Answer<"createPairingCode">, AppError>;
    readonly createAgentToken: (
      space: SpaceId,
      name: string,
    ) => Effect.Effect<Answer<"createAgentToken">, AppError>;
    readonly createConnectorToken: (
      space: SpaceId,
      name: string,
    ) => Effect.Effect<Answer<"createConnectorToken">, AppError>;
    readonly listCredentials: (
      space: SpaceId,
    ) => Effect.Effect<Answer<"listCredentials">, AppError>;
    readonly revokeCredential: (space: SpaceId, id: string) => Effect.Effect<boolean, AppError>;
  }
>()("@manual/cloud/gateway/spaces", {
  make: Effect.gen(function* () {
    const registries = yield* Registry;
    const objects = yield* Space;

    const registry = () => registries.getByName(REGISTRY);

    const object = (space: SpaceId) => objects.getByName(space);

    const reserve = (label: string) =>
      Effect.sync(newSpaceId).pipe(
        Effect.tap((id) =>
          Effect.filterOrFail(
            reached(registry().add(id, label)),
            (added) => added,
            () => noFreeId,
          ),
        ),
        Effect.retry({ times: ID_ATTEMPTS - 1, while: (error) => error === noFreeId }),
      );

    return {
      fetch: Effect.fn("Spaces.fetch")((space: SpaceId, request: Request) =>
        reached(object(space).fetch(HttpServerRequest.fromWeb(request))).pipe(
          Effect.map((response) => HttpServerResponse.toWeb(response)),
        ),
      ),
      list: Effect.suspend(() => reached(registry().list())).pipe(Effect.withSpan("Spaces.list")),
      create: Effect.fn("Spaces.create")(function* (settings: SpaceSettings) {
        const id = yield* reserve(settings.label);

        yield* reached(object(id).configure(id, settings));

        return id;
      }),
      replaceSettings: Effect.fn("Spaces.replaceSettings")(function* (
        space: SpaceId,
        settings: SpaceSettings,
      ) {
        const found = yield* reached(registry().rename(space, settings.label));

        if (found) yield* reached(object(space).configure(space, settings));

        return found;
      }),
      createPairingCode: (space) => reached(object(space).createPairingCode()),
      createAgentToken: (space, name) => reached(object(space).createAgentToken(name)),
      createConnectorToken: (space, name) => reached(object(space).createConnectorToken(name)),
      listCredentials: (space) => reached(object(space).listCredentials()),
      revokeCredential: (space, id) => reached(object(space).revokeCredential(id)),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
