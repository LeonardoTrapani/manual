// A space as the gateway reaches it: `fetch` for its devices and agents, and the operator's methods.
// None of these returns a note, a document or an image.

import * as Cloudflare from "@alchemy.run/cloudflare";
import { type Effect, Schema } from "effect";
import type { ConnectorFeed } from "manual/src/core/connectorFeed.ts";
import type { AppError } from "manual/src/core/errors.ts";
import type { Store } from "manual/src/core/store.ts";

import type { SpaceSettings } from "../settings.ts";
import type { SpaceId } from "../spaceId.ts";

/** No operator created this space. */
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
