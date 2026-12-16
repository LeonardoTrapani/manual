// The spaces as the gateway sees them: one `fetch` per space for its devices and agents, plus
// operator, invite, passkey and OAuth calls. Behind it are the two Durable Object classes.

import { Cause, Context, Effect, Layer, Match, Option, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { AppError } from "manual/src/core/errors.ts";

import {
  Registry,
  type ActiveInvite,
  type ConsumedRegistrationChallenge,
  type InviteRegistrationStart,
  type IssuedInvite,
  type PasskeyLoginStart,
  type RegisteredSpace,
} from "../registry/contract.ts";
import type { SpaceSettings } from "../settings.ts";
import {
  Space,
  type BeginNewRecoveryKeyInput,
  type BeginRecoveryInput,
  type CompleteNewRecoveryKeyInput,
  type CompleteRecoveryInput,
  type ExchangeCodeInput,
  type ExchangeRefreshInput,
  type IssueAuthCodeInput,
  type PasskeyLoginInput,
  type ProvisionWithPasskeyInput,
  type RevokeTokenInput,
  type SpaceOperations,
} from "../space/contract.ts";
import type { SessionInfo } from "../space/identity.ts";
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
    readonly createInvite: (
      label: string,
      ttlHours: number,
    ) => Effect.Effect<IssuedInvite, AppError>;
    readonly listInvites: Effect.Effect<ReadonlyArray<ActiveInvite>, AppError>;
    readonly revokeInvite: (id: string) => Effect.Effect<boolean, AppError>;
    readonly beginInviteRegistration: (
      codeHash: string,
      requestedLabel: string,
    ) => Effect.Effect<InviteRegistrationStart, AppError>;
    readonly consumeRegistrationChallenge: (
      challengeId: string,
      codeHash: string,
    ) => Effect.Effect<ConsumedRegistrationChallenge, AppError>;
    readonly completeInvite: (
      inviteId: string,
      spaceId: SpaceId,
      label: string,
    ) => Effect.Effect<void, AppError>;
    readonly beginPasskeyLogin: Effect.Effect<PasskeyLoginStart, AppError>;
    readonly consumePasskeyLoginChallenge: (challengeId: string) => Effect.Effect<string, AppError>;
    readonly isProvisioned: (space: SpaceId) => Effect.Effect<boolean, AppError>;
    readonly provisionWithPasskey: (
      space: SpaceId,
      input: ProvisionWithPasskeyInput,
    ) => Effect.Effect<Answer<"provisionWithPasskey">, AppError>;
    readonly verifyPasskeyLogin: (
      space: SpaceId,
      input: PasskeyLoginInput,
    ) => Effect.Effect<Answer<"verifyPasskeyLogin">, AppError>;
    readonly beginRecovery: (
      space: SpaceId,
      input: BeginRecoveryInput,
    ) => Effect.Effect<Answer<"beginRecovery">, AppError>;
    readonly completeRecovery: (
      space: SpaceId,
      input: CompleteRecoveryInput,
    ) => Effect.Effect<Answer<"completeRecovery">, AppError>;
    readonly beginNewRecoveryKey: (
      space: SpaceId,
      input: BeginNewRecoveryKeyInput,
    ) => Effect.Effect<Answer<"beginNewRecoveryKey">, AppError>;
    readonly completeNewRecoveryKey: (
      space: SpaceId,
      input: CompleteNewRecoveryKeyInput,
    ) => Effect.Effect<Answer<"completeNewRecoveryKey">, AppError>;
    readonly inspectSession: (
      space: SpaceId,
      sessionSecret: string,
    ) => Effect.Effect<Option.Option<SessionInfo>, AppError>;
    readonly revokeSession: (
      space: SpaceId,
      sessionSecret: string,
    ) => Effect.Effect<void, AppError>;
    readonly revokeGrantBySession: (
      space: SpaceId,
      sessionSecret: string,
      grantId: string,
    ) => Effect.Effect<boolean, AppError>;
    readonly issueAuthCode: (
      space: SpaceId,
      input: IssueAuthCodeInput,
    ) => Effect.Effect<Answer<"issueAuthCode">, AppError>;
    readonly exchangeAuthCode: (
      space: SpaceId,
      input: ExchangeCodeInput,
    ) => Effect.Effect<Answer<"exchangeAuthCode">, AppError>;
    readonly exchangeRefreshToken: (
      space: SpaceId,
      input: ExchangeRefreshInput,
    ) => Effect.Effect<Answer<"exchangeRefreshToken">, AppError>;
    readonly revokeOAuthToken: (
      space: SpaceId,
      input: RevokeTokenInput,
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
      createInvite: (label, ttlHours) => reached(registry().createInvite(label, ttlHours)),
      listInvites: Effect.suspend(() => reached(registry().listInvites())).pipe(
        Effect.withSpan("Spaces.listInvites"),
      ),
      revokeInvite: (id) => reached(registry().revokeInvite(id)),
      beginInviteRegistration: (codeHash, requestedLabel) =>
        reached(registry().beginInviteRegistration(codeHash, requestedLabel)),
      consumeRegistrationChallenge: (challengeId, codeHash) =>
        reached(registry().consumeRegistrationChallenge(challengeId, codeHash)),
      completeInvite: (inviteId, spaceId, label) =>
        reached(registry().completeInvite(inviteId, spaceId, label)),
      beginPasskeyLogin: Effect.suspend(() => reached(registry().beginPasskeyLogin())).pipe(
        Effect.withSpan("Spaces.beginPasskeyLogin"),
      ),
      consumePasskeyLoginChallenge: (challengeId) =>
        reached(registry().consumePasskeyLoginChallenge(challengeId)),
      isProvisioned: (space) => reached(object(space).isProvisioned()),
      provisionWithPasskey: (space, input) => reached(object(space).provisionWithPasskey(input)),
      verifyPasskeyLogin: (space, input) => reached(object(space).verifyPasskeyLogin(input)),
      beginRecovery: (space, input) => reached(object(space).beginRecovery(input)),
      completeRecovery: (space, input) => reached(object(space).completeRecovery(input)),
      beginNewRecoveryKey: (space, input) => reached(object(space).beginNewRecoveryKey(input)),
      completeNewRecoveryKey: (space, input) =>
        reached(object(space).completeNewRecoveryKey(input)),
      inspectSession: Effect.fn("Spaces.inspectSession")((space: SpaceId, sessionSecret: string) =>
        Effect.map(reached(object(space).inspectSession(sessionSecret)), Option.fromNullOr),
      ),
      revokeSession: (space, sessionSecret) => reached(object(space).revokeSession(sessionSecret)),
      revokeGrantBySession: (space, sessionSecret, grantId) =>
        reached(object(space).revokeGrantBySession(sessionSecret, grantId)),
      issueAuthCode: (space, input) => reached(object(space).issueAuthCode(input)),
      exchangeAuthCode: (space, input) => reached(object(space).exchangeAuthCode(input)),
      exchangeRefreshToken: (space, input) => reached(object(space).exchangeRefreshToken(input)),
      revokeOAuthToken: (space, input) => reached(object(space).revokeOAuthToken(input)),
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
