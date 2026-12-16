import * as Cloudflare from "@alchemy.run/cloudflare";
import type { Effect } from "effect";
import type { AppError } from "manual/src/core/errors.ts";

import type { SpaceId } from "../spaceId.ts";

export interface RegisteredSpace {
  readonly id: SpaceId;
  readonly label: string;
  readonly createdAt: number;
}

export interface IssuedInvite {
  readonly id: string;
  readonly code: string;
  readonly label: string;
  readonly expiresAt: string;
}

export interface ActiveInvite {
  readonly id: string;
  readonly label: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface InviteRegistrationStart {
  readonly inviteId: string;
  readonly spaceId: SpaceId;
  readonly challengeId: string;
  readonly challenge: string;
  readonly label: string;
  readonly alreadyReserved: boolean;
}

export interface ConsumedRegistrationChallenge {
  readonly inviteId: string;
  readonly spaceId: SpaceId;
  readonly challenge: string;
  readonly label: string;
}

export interface PasskeyLoginStart {
  readonly challengeId: string;
  readonly challenge: string;
}

export class Registry extends Cloudflare.DurableObject<
  Registry,
  {
    /** False when the id is taken (by a space or a reserved invite). */
    readonly add: (id: SpaceId, label: string) => Effect.Effect<boolean, AppError>;
    /** False when there is no such space. */
    readonly rename: (id: SpaceId, label: string) => Effect.Effect<boolean, AppError>;
    readonly list: () => Effect.Effect<ReadonlyArray<RegisteredSpace>, AppError>;
    readonly createInvite: (
      label: string,
      ttlHours: number,
    ) => Effect.Effect<IssuedInvite, AppError>;
    readonly listInvites: () => Effect.Effect<ReadonlyArray<ActiveInvite>, AppError>;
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
    readonly beginPasskeyLogin: () => Effect.Effect<PasskeyLoginStart, AppError>;
    readonly consumePasskeyLoginChallenge: (challengeId: string) => Effect.Effect<string, AppError>;
  }
>()("Registry") {}
