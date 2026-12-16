// A space as the gateway reaches it: `fetch` for its devices and agents, operator methods, and
// workspace identity / OAuth 2.1 authority. None of these returns a note, a document or an image.

import * as Cloudflare from "@alchemy.run/cloudflare";
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/server";
import { type Effect, Schema } from "effect";
import type { ConnectorFeed } from "manual/src/core/connectorFeed.ts";
import type { SqlNull } from "manual/src/core/db.ts";
import type { AppError } from "manual/src/core/errors.ts";
import type { Store } from "manual/src/core/store.ts";

import type { SpaceSettings } from "../settings.ts";
import type { SpaceId } from "../spaceId.ts";
import type { IssuedOAuthTokens, SessionInfo } from "./identity.ts";

/** No operator or invite created this space. */
export class SpaceMissing extends Schema.TaggedError<
  SpaceMissing,
  { readonly brand: unique symbol }
>()("SpaceMissing", {}) {}

type Failure = SpaceMissing | AppError;

type Feed = (typeof ConnectorFeed)["Service"];

type Credential =
  | ReturnType<Store["listCredentials"]>[number]
  | Effect.Success<Feed["list"]>[number];

export interface ProvisionWithPasskeyInput {
  readonly spaceId: SpaceId;
  readonly label: string;
  readonly challenge: string;
  readonly expectedOrigin: string;
  readonly expectedRPID: string;
  readonly credentialJson: string;
}

export interface PasskeyLoginInput {
  readonly challenge: string;
  readonly expectedOrigin: string;
  readonly expectedRPID: string;
  readonly credentialJson: string;
}

export interface BeginRecoveryInput {
  readonly recoveryKey: string;
  readonly expectedRPID: string;
  readonly removeOthers: boolean;
}

interface BeginRecoveryResult {
  readonly challengeId: string;
  readonly options: PublicKeyCredentialCreationOptionsJSON;
  readonly existingPasskeys: number;
  readonly activeGrants: number;
}

export interface CompleteRecoveryInput {
  readonly challengeId: string;
  readonly recoveryKey: string;
  readonly expectedOrigin: string;
  readonly expectedRPID: string;
  readonly credentialJson: string;
  /** A device was lost or stolen: remove the other passkeys and end every browser session. */
  readonly removeOthers: boolean;
}

interface CompleteRecoveryResult {
  readonly recoveryKey: string;
  readonly session: string;
  readonly existingPasskeys: number;
  readonly activeGrants: number;
}

export interface BeginNewRecoveryKeyInput {
  readonly sessionSecret: string;
  readonly expectedRPID: string;
}

export interface CompleteNewRecoveryKeyInput {
  readonly sessionSecret: string;
  readonly challengeId: string;
  readonly expectedOrigin: string;
  readonly expectedRPID: string;
  readonly credentialJson: string;
}

export interface IssueAuthCodeInput {
  readonly sessionSecret: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly scope: string;
  readonly resource: string;
}

export interface ExchangeCodeInput {
  readonly code: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly resource?: string;
}

export interface ExchangeRefreshInput {
  readonly refreshToken: string;
  readonly clientId: string;
  readonly resource?: string;
  readonly scope?: string;
}

export interface RevokeTokenInput {
  readonly token: string;
  readonly clientId?: string;
}

export type SpaceOperations = {
  /** Creates the space, or replaces its settings: repeating it is harmless. */
  readonly configure: (space: SpaceId, settings: SpaceSettings) => Effect.Effect<void, AppError>;
  /** True once this Durable Object has been provisioned (by operator or invite). */
  readonly isProvisioned: () => Effect.Effect<boolean, AppError>;
  /** Provisions a new workspace with its first passkey, one-time recovery key and "Notes" project. */
  readonly provisionWithPasskey: (
    input: ProvisionWithPasskeyInput,
  ) => Effect.Effect<{ readonly recoveryKey: string; readonly session: string }, AppError>;
  readonly verifyPasskeyLogin: (
    input: PasskeyLoginInput,
  ) => Effect.Effect<{ readonly session: string }, Failure>;
  readonly beginRecovery: (
    input: BeginRecoveryInput,
  ) => Effect.Effect<BeginRecoveryResult, Failure>;
  readonly completeRecovery: (
    input: CompleteRecoveryInput,
  ) => Effect.Effect<CompleteRecoveryResult, Failure>;
  readonly beginNewRecoveryKey: (input: BeginNewRecoveryKeyInput) => Effect.Effect<
    {
      readonly challengeId: string;
      readonly options: PublicKeyCredentialRequestOptionsJSON;
    },
    Failure
  >;
  /** Replaces the recovery key: takes a session and a passkey's answer to the challenge. */
  readonly completeNewRecoveryKey: (
    input: CompleteNewRecoveryKeyInput,
  ) => Effect.Effect<{ readonly recoveryKey: string }, Failure>;
  readonly inspectSession: (sessionSecret: string) => Effect.Effect<SessionInfo | SqlNull, Failure>;
  readonly revokeSession: (sessionSecret: string) => Effect.Effect<void, Failure>;
  readonly revokeGrantBySession: (
    sessionSecret: string,
    grantId: string,
  ) => Effect.Effect<boolean, Failure>;
  readonly issueAuthCode: (
    input: IssueAuthCodeInput,
  ) => Effect.Effect<{ readonly code: string }, Failure>;
  readonly exchangeAuthCode: (
    input: ExchangeCodeInput,
  ) => Effect.Effect<IssuedOAuthTokens, Failure>;
  readonly exchangeRefreshToken: (
    input: ExchangeRefreshInput,
  ) => Effect.Effect<IssuedOAuthTokens, Failure>;
  readonly revokeOAuthToken: (input: RevokeTokenInput) => Effect.Effect<void, Failure>;
  readonly createPairingCode: () => Effect.Effect<ReturnType<Store["createPairingCode"]>, Failure>;
  readonly createAgentToken: (
    name: string,
  ) => Effect.Effect<ReturnType<Store["createAgentToken"]>, Failure>;
  /** The space's one connector; refused while it has another. */
  readonly createConnectorToken: (
    name: string,
  ) => Effect.Effect<Effect.Success<ReturnType<Feed["issue"]>>, Failure>;
  /** The active ones: a revoked credential is not listed. */
  readonly listCredentials: () => Effect.Effect<ReadonlyArray<Credential>, Failure>;
  /** False when there is no such active credential. */
  readonly revokeCredential: (id: string) => Effect.Effect<boolean, Failure>;
};

export class Space extends Cloudflare.DurableObject<Space, SpaceOperations>()("Space") {}
