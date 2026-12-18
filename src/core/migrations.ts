// The schema of a space: the numbered files of ./migrations, applied in order by Alchemy's SQL
// migrations (Cloudflare.SqlMigrations in apps/cloud, its applier in tests), which record each file
// in `__alchemy_migrations`. A deployed file never changes: a change is a new file, numbered next.
// File 9 revokes the grants of the retired OAuth server (`grt_…` ids; Better Auth's shadow grants
// have plain ids) rather than deleting them: nothing keyed on them may stay live.
//
// Spaces created before kept their history in `schema_version`, one row per migration of an array
// in code that the files reproduce byte for byte: version N is file N. Opening such a space records
// those files as applied, so none runs twice. A space opens in one transaction: its history and the
// files it applies commit together, or not at all.

import * as Arr from "effect/Array";

import type { SpaceSql } from "./sql.ts";

/** The migration files of the code that runs. */
export interface Migrations {
  /** In order, as Alchemy records them: the file's name (`0001_core.sql`) and the SHA-256 of its text. */
  readonly records: ReadonlyArray<{ readonly name: string; readonly hash: string }>;
  /** Applies, synchronously, each file not recorded yet, and records it. */
  readonly apply: () => void;
}

/** Alchemy's own table, created as Alchemy creates it (AlchemyFormat.ts, SQLite): it adopts it as is. */
const CREATE_HISTORY = `CREATE TABLE IF NOT EXISTS "__alchemy_migrations" (
  id INTEGER PRIMARY KEY,
  hash text NOT NULL,
  created_at numeric,
  name text,
  applied_at TEXT
);`;

const hasTable = (storage: SpaceSql, name: string) =>
  storage.sql
    .exec("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?", name)
    .toArray().length > 0;

/** A file's number: `0009_…` is 9. */
const numberOf = (name: string) => Number.parseInt(name, 10);

/**
 * Records as applied the file of each version in `schema_version`, which the code before ran. A
 * version past the last file is newer code's: it is recorded once its file exists here.
 */
const adoptVersions = (storage: SpaceSql, records: Migrations["records"]) => {
  if (!hasTable(storage, "schema_version")) return;

  if (!hasTable(storage, "__alchemy_migrations")) storage.sql.exec(CREATE_HISTORY);

  const recorded = new Set(
    Arr.map(
      storage.sql.exec<{ name: string }>('SELECT name FROM "__alchemy_migrations"').toArray(),
      ({ name }) => name,
    ),
  );

  const versions = storage.sql
    .exec<{ version: number }>("SELECT DISTINCT version FROM schema_version ORDER BY version")
    .toArray();

  Arr.forEach(versions, ({ version }) => {
    const record = records[version - 1];

    if (record === undefined || recorded.has(record.name)) return;

    if (numberOf(record.name) !== version) {
      throw new RangeError(
        `Migration ${version} is ${record.name}: files must be numbered 1, 2, 3…`,
      );
    }

    storage.sql.exec(
      `INSERT INTO "__alchemy_migrations" (hash, created_at, name, applied_at) VALUES (?, NULL, ?, datetime('now'))`,
      record.hash,
      record.name,
    );
  });
};

/**
 * Minimal compatibility, removable once no deploy can roll back to the code before Alchemy's
 * migrations (1aea2e7 and older): that code runs every migration `schema_version` does not list, so
 * it lists every file applied.
 */
const mirrorVersions = (storage: SpaceSql) => {
  if (!hasTable(storage, "schema_version")) {
    storage.sql.exec("CREATE TABLE schema_version (version INTEGER NOT NULL)");
  }

  storage.sql.exec(`
    INSERT INTO schema_version (version)
    SELECT DISTINCT CAST(name AS INTEGER) FROM "__alchemy_migrations" AS applied
     WHERE NOT EXISTS (SELECT 1 FROM schema_version WHERE version = CAST(applied.name AS INTEGER))
  `);
};

/** Brings the schema up to date: adopts the history of before, applies the files, mirrors it back. */
export const migrate = (storage: SpaceSql, { records, apply }: Migrations) =>
  storage.transactionSync(() => {
    adoptVersions(storage, records);
    apply();
    mirrorVersions(storage);
  });
