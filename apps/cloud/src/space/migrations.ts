// The migration files of a space (manual/src/core/migrations), as Cloudflare.SqlMigrations carries
// them into the Durable Object: read at deploy, embedded in the bundle, applied when a space opens.

import * as Cloudflare from "@alchemy.run/cloudflare";
import type { RuntimeContext } from "alchemy/RuntimeContext";
import { Effect } from "effect";
import type { Migrations } from "manual/src/core/migrations.ts";

/** Read in the Durable Object's outer Effect; the path is relative to apps/cloud, where Alchemy runs. */
export const spaceMigrations = Cloudflare.SqlMigrations("../../src/core/migrations");

/**
 * The files as a space applies them, in the inner Effect: Alchemy's applier runs synchronously,
 * inside the transaction the space opens with (src/core/migrations.ts).
 */
export const applied = (migrations: Cloudflare.SqlMigrations) =>
  Effect.map(
    Effect.context<Cloudflare.DurableObjectState | RuntimeContext>(),
    (runtime): Migrations => ({
      records: migrations.records,
      apply: () => Effect.runSyncWith(runtime)(migrations.apply()),
    }),
  );
