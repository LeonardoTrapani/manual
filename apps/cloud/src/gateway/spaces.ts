// The spaces as the gateway sees them: one `fetch` per space for its devices and agents, plus
// workspace provisioning, shadow OAuth grants, and operator calls.

import { Cause, Context, Effect, Layer, Match, Option, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { AppError } from "manual/src/core/errors.ts";

import { Registry, type RegisteredSpace } from "../registry/contract.ts";
import { defaultSpaceSettings, type SpaceSettings } from "../settings.ts";
import { Space, type SpaceOperations } from "../space/contract.ts";
import type { ExternalOAuthGrantInput } from "../space/externalGrants.ts";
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
    /** Reserves a unique id in the Registry without configuring the Space DO yet. */
    readonly reserve: (label: string) => Effect.Effect<SpaceId, AppError>;
    /** Releases a Registry reservation or removes a deleted space from the Registry. */
    readonly removeFromRegistry: (space: SpaceId) => Effect.Effect<boolean, AppError>;
    /** Idempotently configures the Space DO with default settings if not yet provisioned. */
    readonly ensureProvisioned: (space: SpaceId, label: string) => Effect.Effect<void, AppError>;
    /** False when there is no such space. */
    readonly replaceSettings: (
      space: SpaceId,
      settings: SpaceSettings,
    ) => Effect.Effect<boolean, AppError>;
    readonly isProvisioned: (space: SpaceId) => Effect.Effect<boolean, AppError>;
    readonly ensureOAuthGrant: (
      space: SpaceId,
      input: ExternalOAuthGrantInput,
    ) => Effect.Effect<void, AppError>;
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
    /** Deletes the Space DO's SQLite storage, alarms, R2 blobs, and Registry entry. */
    readonly destroy: (space: SpaceId) => Effect.Effect<boolean, AppError>;
  }
>()("@manual/cloud/gateway/spaces", {
  make: Effect.gen(function* () {
    const registries = yield* Registry;
    const objects = yield* Space;

    const registry = () => registries.getByName(REGISTRY);

    const object = (space: SpaceId) => objects.getByName(space);

    const reserve = Effect.fn("Spaces.reserve")((label: string) =>
      Effect.sync(newSpaceId).pipe(
        Effect.tap((id) =>
          Effect.filterOrFail(
            reached(registry().add(id, label)),
            (added) => added,
            () => noFreeId,
          ),
        ),
        Effect.retry({ times: ID_ATTEMPTS - 1, while: (error) => error === noFreeId }),
      ),
    );

    const ensureProvisioned = Effect.fn("Spaces.ensureProvisioned")(function* (
      space: SpaceId,
      label: string,
    ) {
      const already = yield* reached(object(space).isProvisioned());

      if (!already) {
        yield* reached(object(space).configure(space, defaultSpaceSettings(label)));
      }
    });

    /**
     * Always asks the object to delete its storage, provisioned or not: a delete that failed half
     * way leaves an object that looks empty and still holds data, and repeating it must finish it.
     */
    const destroy = Effect.fn("Spaces.destroy")(function* (space: SpaceId) {
      const provisioned = yield* reached(object(space).isProvisioned());

      yield* reached(object(space).destroy(space));

      const removed = yield* reached(registry().remove(space));

      return provisioned || removed;
    });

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
      reserve,
      removeFromRegistry: (space: SpaceId) => reached(registry().remove(space)),
      ensureProvisioned,
      replaceSettings: Effect.fn("Spaces.replaceSettings")(function* (
        space: SpaceId,
        settings: SpaceSettings,
      ) {
        const found = yield* reached(registry().rename(space, settings.label));

        if (found) yield* reached(object(space).configure(space, settings));

        return found;
      }),
      isProvisioned: (space) => reached(object(space).isProvisioned()),
      ensureOAuthGrant: (space, input) => reached(object(space).ensureOAuthGrant(input)),
      createPairingCode: (space) => reached(object(space).createPairingCode()),
      createAgentToken: (space, name) => reached(object(space).createAgentToken(name)),
      createConnectorToken: (space, name) => reached(object(space).createConnectorToken(name)),
      listCredentials: (space) => reached(object(space).listCredentials()),
      revokeCredential: (space, id) => reached(object(space).revokeCredential(id)),
      destroy,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
