// Alchemy's runtime applier of SQL migrations, as Cloudflare.SqlMigrations' `apply()` runs it
// (@alchemy.run/cloudflare, Workers/SqlMigrationsApply.ts), for storage outside an Alchemy Durable
// Object: node:sqlite (./sqlite.ts) and plain workerd (apps/cloud/test/fixtures/workerd.ts). Its
// imports are Alchemy's internal modules, pinned with @alchemy.run/cloudflare.

import {
  applySqlMigrationSnapshot,
  makeSyncSqlExecutor,
} from "@alchemy.run/sql/Migrations/Embedded";
import type { MigrationRecord } from "@alchemy.run/sql/Migrations";
import { Data, Effect } from "effect";

import type { Migrations } from "../../src/core/migrations.ts";
import type { SpaceSql } from "../../src/core/sql.ts";

/** The snapshot `Cloudflare.SqlMigrations` embeds in a bundle (`SqlMigrationSnapshot`). */
class Snapshot extends Data.TaggedClass("Cloudflare.SqlMigrations")<{
  readonly table: string;
  readonly records: ReadonlyArray<MigrationRecord>;
}> {}

/** `records` applied to `storage` as a Durable Object applies them. */
export const alchemyMigrations = (
  storage: SpaceSql,
  records: ReadonlyArray<MigrationRecord>,
): Migrations => ({
  records,
  apply: () =>
    Effect.runSync(
      applySqlMigrationSnapshot(
        new Snapshot({ table: "__alchemy_migrations", records }),
        makeSyncSqlExecutor(storage),
      ),
    ),
});
