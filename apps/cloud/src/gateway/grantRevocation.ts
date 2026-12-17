// Revoking an agent authorized through Better Auth touches two stores: the Space Durable Object's
// shadow grant and D1's consent and token rows. No transaction spans both, so the order makes a
// failed revoke safe to retry: the shadow grant goes first (idempotent), D1 last. If the Space
// call fails, D1 still holds the consent, the grant stays listed, and retrying finishes the job.

import { Effect, Option } from "effect";
import type { AppError } from "manual/src/core/errors.ts";

import type { ExternalOAuthGrantInput } from "../space/externalGrants.ts";
import type { SpaceId } from "../spaceId.ts";
import type { Spaces } from "./spaces.ts";

export interface RevocationSteps<G, E, R> {
  /** The grant still on record, if any. */
  readonly find: Effect.Effect<Option.Option<G>, E, R>;
  /** Revokes the Space's shadow grant; must be idempotent. */
  readonly revokeShadow: (grant: G) => Effect.Effect<void, E, R>;
  /** Deletes the consent and its token rows. */
  readonly deleteRows: (grant: G) => Effect.Effect<void, E, R>;
}

/** Runs one revoke in retry-safe order; none when there is nothing left to revoke. */
export const revokeInOrder = <G, E, R>(
  steps: RevocationSteps<G, E, R>,
): Effect.Effect<Option.Option<G>, E, R> =>
  Effect.flatMap(
    steps.find,
    Option.match({
      onNone: () => Effect.succeedNone,
      onSome: (grant) =>
        steps
          .revokeShadow(grant)
          .pipe(Effect.andThen(steps.deleteRows(grant)), Effect.as(Option.some(grant))),
    }),
  );

/**
 * Revokes a consent's shadow grant in a space. Ensuring the row first leaves a revoked row even if
 * the agent never reached the space, and a revoked id is never reactivated, so a request racing
 * the revoke cannot bring it back. A space that is gone has nothing to revoke.
 */
export const revokeShadowGrant =
  (spaces: (typeof Spaces)["Service"], space: SpaceId) =>
  (grant: ExternalOAuthGrantInput): Effect.Effect<void, AppError> =>
    spaces.ensureOAuthGrant(space, grant).pipe(
      Effect.andThen(spaces.revokeCredential(space, grant.id)),
      Effect.asVoid,
      Effect.catchIf(
        (err) => err.code === "space_not_found",
        () => Effect.void,
      ),
    );
