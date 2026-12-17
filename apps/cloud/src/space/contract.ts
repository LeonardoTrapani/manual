// A space as the gateway reaches it: `fetch` for its devices and agents, shadow OAuth grants for
// Better Auth MCP clients, and operator methods. None of these returns a note, document or image.

import * as Cloudflare from "@alchemy.run/cloudflare";
import { type Effect, Schema } from "effect";
import type { ConnectorFeed } from "manual/src/core/connectorFeed.ts";
import type { AppError } from "manual/src/core/errors.ts";
import type { Store } from "manual/src/core/store.ts";

import type { SpaceSettings } from "../settings.ts";
import type { SpaceId } from "../spaceId.ts";
import type { ExternalOAuthGrantInput } from "./externalGrants.ts";

/** Internal header set only by the Gateway over the private DO binding after Better Auth verification. */
export const INTERNAL_AGENT_HEADER = "x-manual-auth-agent";

/** No operator or Google sign-up created this space. */
export class SpaceMissing extends Schema.TaggedError<
  SpaceMissing,
  { readonly brand: unique symbol }
>()("SpaceMissing", {}) {}

type Failure = SpaceMissing | AppError;

type Feed = (typeof ConnectorFeed)["Service"];

type Credential =
  | ReturnType<Store["listCredentials"]>[number]
  | Effect.Success<Feed["list"]>[number];

export type SpaceOperations = {
  /** Creates the space, or replaces its settings: repeating it is harmless. */
  readonly configure: (space: SpaceId, settings: SpaceSettings) => Effect.Effect<void, AppError>;
  /** True once this Durable Object has been provisioned. */
  readonly isProvisioned: () => Effect.Effect<boolean, AppError>;
  /** Mirrors an approved Better Auth consent into `oauth_grants` for per-agent inbox/events/files. */
  readonly ensureOAuthGrant: (input: ExternalOAuthGrantInput) => Effect.Effect<void, Failure>;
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
  /** Permanently deletes this space's R2 objects, alarms, and Durable Object SQLite storage. */
  readonly destroy: (space: SpaceId) => Effect.Effect<void, AppError>;
};

export class Space extends Cloudflare.DurableObject<Space, SpaceOperations>()("Space") {}
