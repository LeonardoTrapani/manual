import * as Cloudflare from "@alchemy.run/cloudflare";
import type { Effect } from "effect";
import type { AppError } from "manual/src/core/errors.ts";

import type { SpaceId } from "../spaceId.ts";

export interface RegisteredSpace {
  readonly id: SpaceId;
  readonly label: string;
  readonly createdAt: number;
}

export class Registry extends Cloudflare.DurableObject<
  Registry,
  {
    /** False when the id is already taken. */
    readonly add: (id: SpaceId, label: string) => Effect.Effect<boolean, AppError>;
    /** False when there is no such space. */
    readonly rename: (id: SpaceId, label: string) => Effect.Effect<boolean, AppError>;
    /** False when there is no such space. */
    readonly remove: (id: SpaceId) => Effect.Effect<boolean, AppError>;
    readonly list: () => Effect.Effect<ReadonlyArray<RegisteredSpace>, AppError>;
  }
>()("Registry") {}
