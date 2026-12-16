// Workspace backup (streaming ZIP) and validated atomic restore (streaming ZIP reader).
// Never exports or restores credentials, tokens, pairing codes, connectors, deliveries, recovery
// keys or event secrets. Preserves all sessions, documents, old revisions, renders, prompts,
// statuses, ids and original ink JSON byte for byte, with bounded memory (one blob at a time).

import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { Blobs, uploadedImage } from "../core/blobs.ts";
import { Database, type Db, type SqlNull } from "../core/db.ts";
import { normalizeSource } from "../core/document.ts";
import { AppError, attempt, toAppError } from "../core/errors.ts";
import { canonicalJson, createSha256, newId, sha256 } from "../core/ids.ts";
import { parseJson } from "../core/json.ts";
import { LIMITS } from "../protocol/device.ts";
import { pngInfo } from "../render/png.ts";
import { crc32, utf8Bytes } from "./bytes.ts";
import {
  streamZip,
  zipEntriesStream,
  type ZipReadEntry,
  type ZipReadLimits,
  type ZipWriteEntry,
} from "./zip.ts";

export const BACKUP_FORMAT = "manual-workspace-backup";

export const BACKUP_VERSION = 1;

const PAGE_SIZE = 200;

const MIB = 1024 * 1024;

/**
 * Cloudflare Free and Pro plans cap incoming HTTP request bodies at 100 MB (HTTP 413 at the edge
 * before reaching the Worker). Using 100,000,000 bytes stays under both decimal 100 MB and 100 MiB.
 */
export const HOSTED_RESTORE_UPLOAD_BYTES = 100_000_000;

const MAX_METADATA_BYTES = 10 * MIB;

export const DEFAULT_RESTORE_LIMITS: ZipReadLimits = {
  maxCompressedBytes: HOSTED_RESTORE_UPLOAD_BYTES,
  maxUncompressedBytes: 200 * MIB,
  maxEntries: 50_000,
  maxEntryBytes: (path) => {
    if (Str.startsWith("blobs/")(path)) return LIMITS.imageBytes;

    if (Str.startsWith("ink/")(path)) return LIMITS.inkBytes;

    return MAX_METADATA_BYTES;
  },
  maxCompressionRatio: 100,
  ratioThresholdBytes: MIB,
};

const DATA_PATHS = [
  "data/sessions.ndjson",
  "data/page_bindings.ndjson",
  "data/documents.ndjson",
  "data/revisions.ndjson",
  "data/renders.ndjson",
  "data/prompts.ndjson",
  "data/blobs.ndjson",
] as const;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

const INK_PATH = /^ink\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.json$/u;

const BLOB_PATH = /^blobs\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.png$/u;

const SHA256_HEX = /^[0-9a-f]{64}$/u;

const isAllowedBackupPath = (path: string): boolean =>
  path === "manifest.json" ||
  Arr.contains(DATA_PATHS, path) ||
  INK_PATH.test(path) ||
  BLOB_PATH.test(path);

const encodeJsonSync = (value: Schema.Json): string => canonicalJson(value);

const isoMs = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

// ------------------------------------------------------------------ schemas

const IdString = Schema.String.check(Schema.isPattern(SAFE_ID));

const NonNegInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const PosInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

const ManifestEntrySchema = Schema.Struct({
  path: Schema.String,
  sha256: Schema.String.check(Schema.isPattern(SHA256_HEX)),
  bytes: NonNegInt,
});

const BackupCountsSchema = Schema.Struct({
  sessions: NonNegInt,
  pageBindings: NonNegInt,
  documents: NonNegInt,
  revisions: NonNegInt,
  renders: NonNegInt,
  prompts: NonNegInt,
  blobs: NonNegInt,
  ink: NonNegInt,
});

const BackupManifestSchema = Schema.Struct({
  format: Schema.String,
  version: Schema.Int,
  createdAt: Schema.String,
  counts: BackupCountsSchema,
  entries: Schema.Array(ManifestEntrySchema),
});

type BackupManifest = typeof BackupManifestSchema.Type;

type BackupCounts = typeof BackupCountsSchema.Type;

const SessionRecordSchema = Schema.Struct({
  id: IdString,
  project_key: Schema.String,
  title: Schema.String,
  created_by: Schema.String,
  created_at: Schema.Finite,
  updated_at: Schema.Finite,
});

const PageBindingRecordSchema = Schema.Struct({
  device_id: Schema.String,
  page_key: Schema.String,
  session_id: IdString,
  created_at: Schema.Finite,
});

const DocumentRecordSchema = Schema.Struct({
  id: IdString,
  session_id: IdString,
  title: Schema.String,
  latest_revision: PosInt,
  created_at: Schema.Finite,
  updated_at: Schema.Finite,
});

const RevisionRecordSchema = Schema.Struct({
  document_id: IdString,
  revision: PosInt,
  base_revision: Schema.NullOr(PosInt),
  source_json: Schema.String,
  note: Schema.NullOr(Schema.String),
  resolves_json: Schema.String,
  merged: Schema.Literals([0, 1]),
  created_at: Schema.Finite,
});

const RenderRecordSchema = Schema.Struct({
  document_id: IdString,
  revision: PosInt,
  section_id: IdString,
  blob_id: IdString,
});

const PromptRecordSchema = Schema.Struct({
  id: IdString,
  device_id: Schema.String,
  client_id: Schema.String,
  request_hash: Schema.String,
  session_id: IdString,
  kind: Schema.Literals(["page", "lasso"]),
  document_id: Schema.NullOr(IdString),
  revision: Schema.NullOr(PosInt),
  section_id: Schema.NullOr(IdString),
  meta_json: Schema.String,
  has_ink: Schema.Boolean,
  image_blob_id: IdString,
  page_blob_id: Schema.NullOr(IdString),
  status: Schema.Literals(["received", "delivered", "seen", "resolved"]),
  resolved_revision: Schema.NullOr(PosInt),
  device_created_at: Schema.NullOr(Schema.String),
  created_at: Schema.Finite,
  seen_at: Schema.NullOr(Schema.Finite),
  resolved_at: Schema.NullOr(Schema.Finite),
});

const BlobRecordSchema = Schema.Struct({
  id: IdString,
  mime: Schema.Literal("image/png"),
  sha256: Schema.String.check(Schema.isPattern(SHA256_HEX)),
  width: PosInt,
  height: PosInt,
  bytes: PosInt,
  created_at: Schema.Finite,
});

type SessionRecord = typeof SessionRecordSchema.Type;

type PageBindingRecord = typeof PageBindingRecordSchema.Type;

type DocumentRecord = typeof DocumentRecordSchema.Type;

type RevisionRecord = typeof RevisionRecordSchema.Type;

type RenderRecord = typeof RenderRecordSchema.Type;

type PromptRecord = typeof PromptRecordSchema.Type;

type BlobRecord = typeof BlobRecordSchema.Type;

// ------------------------------------------------------------------ empty workspace check

interface CountRow {
  readonly n: number;
}

const countOf = (db: Db, sql: string, ...params: ReadonlyArray<string | number>): number =>
  Number(db.get<CountRow>(sql, ...params)?.n ?? 0);

/**
 * Returns ids of an untouched seeded sample document/session (if present) that do not disqualify
 * an empty workspace from restore. Any edit (revision > 1) or annotation marks it touched.
 */
const EMPTY_IDS: ReadonlyArray<string> = [];

const untouchedSampleIds = (db: Db) => {
  const sampleSessions = db.all<{ id: string }>(
    `SELECT id FROM sessions
      WHERE (created_by = 'sample' OR id = 'ses_sample')
        AND NOT EXISTS (SELECT 1 FROM prompts p WHERE p.session_id = sessions.id)
        AND NOT EXISTS (SELECT 1 FROM page_bindings pb WHERE pb.session_id = sessions.id)
        AND NOT EXISTS (
          SELECT 1 FROM documents d
           WHERE d.session_id = sessions.id
             AND (d.latest_revision > 1 OR (SELECT count(*) FROM revisions r WHERE r.document_id = d.id) > 1)
        )`,
  );

  const sessionIds = Arr.map(sampleSessions, (row) => row.id);

  if (sessionIds.length === 0) {
    return { sessionIds: EMPTY_IDS, documentIds: EMPTY_IDS };
  }

  const sampleDocs = db.all<{ id: string }>(
    `SELECT id FROM documents
      WHERE session_id IN (SELECT id FROM sessions WHERE created_by = 'sample' OR id = 'ses_sample')
        AND latest_revision = 1
        AND (SELECT count(*) FROM revisions r WHERE r.document_id = documents.id) <= 1
        AND NOT EXISTS (SELECT 1 FROM prompts p WHERE p.document_id = documents.id)`,
  );

  return { sessionIds, documentIds: Arr.map(sampleDocs, (row) => row.id) };
};

/** True when the workspace holds no user data (an untouched sample document does not count). */
export const isWorkspaceEmpty = (db: Db): boolean => {
  if (countOf(db, "SELECT count(*) AS n FROM prompts") > 0) return false;

  if (countOf(db, "SELECT count(*) AS n FROM page_bindings") > 0) return false;

  const sample = untouchedSampleIds(db);
  const totalDocs = countOf(db, "SELECT count(*) AS n FROM documents");
  const totalSessions = countOf(db, "SELECT count(*) AS n FROM sessions");

  return totalDocs <= sample.documentIds.length && totalSessions <= sample.sessionIds.length;
};

const clearUntouchedSample = (db: Db): void => {
  const sample = untouchedSampleIds(db);

  for (const docId of sample.documentIds) {
    const renderBlobs = db.all<{ blob_id: string }>(
      "SELECT blob_id FROM renders WHERE document_id = ?",
      docId,
    );

    db.run("DELETE FROM renders WHERE document_id = ?", docId);
    db.run("DELETE FROM revisions WHERE document_id = ?", docId);
    db.run("DELETE FROM documents WHERE id = ?", docId);

    for (const row of renderBlobs) {
      db.run("DELETE FROM blobs WHERE id = ?", row.blob_id);
    }
  }

  for (const sessionId of sample.sessionIds) {
    db.run("DELETE FROM sessions WHERE id = ?", sessionId);
  }
};

// ------------------------------------------------------------------ backup queries

const REFERENCED_BLOBS_WHERE = `
  id IN (
    SELECT image_blob_id FROM prompts
    UNION
    SELECT page_blob_id FROM prompts WHERE page_blob_id IS NOT NULL
    UNION
    SELECT blob_id FROM renders
  )
`;

interface RawBlobMeta {
  readonly id: string;
  readonly mime: string;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly inline_size: number;
  readonly created_at: number;
}

interface RawPromptExportRow {
  readonly id: string;
  readonly device_id: string;
  readonly client_id: string;
  readonly request_hash: string;
  readonly session_id: string;
  readonly kind: "page" | "lasso";
  readonly document_id: string | SqlNull;
  readonly revision: number | SqlNull;
  readonly section_id: string | SqlNull;
  readonly meta_json: string;
  readonly has_ink: number;
  readonly image_blob_id: string;
  readonly page_blob_id: string | SqlNull;
  readonly status: "received" | "delivered" | "seen" | "resolved";
  readonly resolved_revision: number | SqlNull;
  readonly device_created_at: string | SqlNull;
  readonly created_at: number;
  readonly seen_at: number | SqlNull;
  readonly resolved_at: number | SqlNull;
}

const querySessionPage = (db: Db, offset: number): ReadonlyArray<SessionRecord> =>
  db.all<SessionRecord>(
    "SELECT id, project_key, title, created_by, created_at, updated_at FROM sessions ORDER BY created_at, id LIMIT ? OFFSET ?",
    PAGE_SIZE,
    offset,
  );

const queryPageBindingPage = (db: Db, offset: number): ReadonlyArray<PageBindingRecord> =>
  db.all<PageBindingRecord>(
    "SELECT device_id, page_key, session_id, created_at FROM page_bindings ORDER BY device_id, page_key LIMIT ? OFFSET ?",
    PAGE_SIZE,
    offset,
  );

const queryDocumentPage = (db: Db, offset: number): ReadonlyArray<DocumentRecord> =>
  db.all<DocumentRecord>(
    "SELECT id, session_id, title, latest_revision, created_at, updated_at FROM documents ORDER BY created_at, id LIMIT ? OFFSET ?",
    PAGE_SIZE,
    offset,
  );

const queryRevisionPage = (db: Db, offset: number): ReadonlyArray<RevisionRecord> =>
  db.all<RevisionRecord>(
    "SELECT document_id, revision, base_revision, source_json, note, resolves_json, merged, created_at FROM revisions ORDER BY document_id, revision LIMIT ? OFFSET ?",
    PAGE_SIZE,
    offset,
  );

const queryRenderPage = (db: Db, offset: number): ReadonlyArray<RenderRecord> =>
  db.all<RenderRecord>(
    "SELECT document_id, revision, section_id, blob_id FROM renders ORDER BY document_id, revision, section_id LIMIT ? OFFSET ?",
    PAGE_SIZE,
    offset,
  );

const queryPromptPage = (db: Db, offset: number): ReadonlyArray<PromptRecord> =>
  Arr.map(
    db.all<RawPromptExportRow>(
      `SELECT id, device_id, client_id, request_hash, session_id, kind, document_id, revision, section_id,
              meta_json, CASE WHEN ink_json IS NOT NULL THEN 1 ELSE 0 END AS has_ink,
              image_blob_id, page_blob_id, status, resolved_revision, device_created_at, created_at, seen_at, resolved_at
         FROM prompts ORDER BY created_at, id LIMIT ? OFFSET ?`,
      PAGE_SIZE,
      offset,
    ),
    (row): PromptRecord => ({ ...row, has_ink: row.has_ink === 1 }),
  );

interface MeasuredNdjson {
  readonly path: string;
  readonly sha256: string;
  readonly crc32: number;
  readonly bytes: number;
  readonly rows: number;
}

const measureNdjson = <A extends Schema.Json>(
  path: string,
  fetchPage: (offset: number) => ReadonlyArray<A>,
): MeasuredNdjson => {
  const hash = createSha256();
  let runningCrc = 0;
  let bytes = 0;
  let rows = 0;
  let offset = 0;

  for (;;) {
    const page = fetchPage(offset);

    if (page.length === 0) break;

    for (const row of page) {
      const line = utf8Bytes(`${encodeJsonSync(row)}\n`);

      hash.update(line);
      runningCrc = crc32(line, runningCrc);
      bytes += line.byteLength;
      rows += 1;
    }

    offset += page.length;

    if (page.length < PAGE_SIZE) break;
  }

  return { path, sha256: hash.digest("hex"), crc32: runningCrc, bytes, rows };
};

const ndjsonStream = <A extends Schema.Json>(
  fetchPage: (offset: number) => ReadonlyArray<A>,
): ReadableStream<Uint8Array<ArrayBuffer>> => {
  let offset = 0;
  let done = false;

  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (done) {
        controller.close();

        return;
      }

      const page = fetchPage(offset);

      if (page.length === 0) {
        done = true;
        controller.close();

        return;
      }

      const lines = Arr.join(
        Arr.map(page, (row) => `${encodeJsonSync(row)}\n`),
        "",
      );

      controller.enqueue(utf8Bytes(lines));
      offset += page.length;

      if (page.length < PAGE_SIZE) done = true;
    },
  });
};

// ------------------------------------------------------------------ restore helpers

const restoreError = (code: string, message: string, status = 422, cause?: unknown): AppError =>
  new AppError({ status, code, message, cause });

const decodeUtf8 = (bytes: Uint8Array, label: string): Effect.Effect<string, AppError> =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    catch: (cause) => restoreError("invalid_backup", `${label} is not valid UTF-8`, 422, cause),
  });

const parseNdjson = <S extends Schema.Top & Schema.Decoder<unknown>>(
  bytes: Uint8Array,
  path: string,
  schema: S,
): Effect.Effect<ReadonlyArray<S["Type"]>, AppError> =>
  Effect.gen(function* () {
    const text = yield* decodeUtf8(bytes, path);

    if (text.length === 0) return [];

    const trimmed = Str.endsWith("\n")(text) ? Str.slice(0, -1)(text) : text;
    const lines = Str.split("\n")(trimmed);
    const rows: Array<S["Type"]> = [];

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";

      if (line.length === 0) continue;

      const parsed = yield* parseJson(line).pipe(
        Effect.mapError((cause) =>
          restoreError("invalid_backup", `${path}:${index + 1} is not valid JSON`, 422, cause),
        ),
      );

      const decoded = yield* Schema.decodeEffect(schema)(parsed).pipe(
        Effect.mapError((cause) =>
          restoreError("invalid_backup", `${path}:${index + 1}: ${cause.message}`, 422, cause),
        ),
      );

      rows.push(decoded);
    }

    return rows;
  });

const ensureRestoreStagingTables = (db: Db): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS restore_staged_blobs (
      restore_id TEXT NOT NULL,
      id TEXT NOT NULL,
      bytes BLOB NOT NULL,
      PRIMARY KEY (restore_id, id)
    );
    CREATE TABLE IF NOT EXISTS restore_staged_ink (
      restore_id TEXT NOT NULL,
      prompt_id TEXT NOT NULL,
      ink_json TEXT NOT NULL,
      PRIMARY KEY (restore_id, prompt_id)
    );
  `);
};

const cleanupStagingTables = (db: Db, restoreId: string): void => {
  db.run("DELETE FROM restore_staged_blobs WHERE restore_id = ?", restoreId);
  db.run("DELETE FROM restore_staged_ink WHERE restore_id = ?", restoreId);
};

/**
 * Rows a restore staged before the object died with it: no restore runs before the service starts,
 * so every staged row is left over. Their images are orphans that the blob sweep removes.
 */
const dropAbandonedStaging = (db: Db): void => {
  const tables = db.get<{ n: number }>(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('restore_staged_blobs', 'restore_staged_ink')",
  );

  if ((tables?.n ?? 0) === 0) return;

  db.run("DELETE FROM restore_staged_blobs");
  db.run("DELETE FROM restore_staged_ink");
};

const restoreInProgress = () =>
  new AppError({
    status: 409,
    code: "restore_in_progress",
    message: "Another restore of this workspace is running; try again when it has finished",
  });

/** Longest wait for the next part of an upload before the restore gives up. */
const RESTORE_IDLE = Duration.minutes(2);

const stalled = () =>
  new AppError({
    status: 408,
    code: "restore_stalled",
    message: "The upload stopped sending data; upload the backup again",
  });

const restoreInterrupted = (message: string) =>
  new AppError({ status: 409, code: "restore_interrupted", message });

interface StagedBlobMeta {
  readonly sha256: string;
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly inlineStaged: boolean;
}

const SourceEnvelope = Schema.Struct({
  title: Schema.optionalKey(Schema.Unknown),
  sections: Schema.optionalKey(Schema.Unknown),
});

const StringArraySchema = Schema.Array(Schema.String);

const validateRevisionSource = (row: RevisionRecord): Effect.Effect<void, AppError> =>
  Effect.gen(function* () {
    const rawSource = yield* parseJson(row.source_json).pipe(
      Effect.mapError((cause) =>
        restoreError(
          "invalid_backup",
          `Invalid source_json in revision ${row.document_id}#${row.revision}`,
          422,
          cause,
        ),
      ),
    );

    const envelope = yield* Schema.decodeUnknownEffect(SourceEnvelope)(rawSource).pipe(
      Effect.mapError((cause) =>
        restoreError(
          "invalid_backup",
          `Invalid source_json in revision ${row.document_id}#${row.revision}`,
          422,
          cause,
        ),
      ),
    );

    yield* attempt(() => normalizeSource(envelope.title, envelope.sections));

    const rawResolves = yield* parseJson(row.resolves_json).pipe(
      Effect.mapError((cause) =>
        restoreError(
          "invalid_backup",
          `Invalid resolves_json in revision ${row.document_id}#${row.revision}`,
          422,
          cause,
        ),
      ),
    );

    yield* Schema.decodeUnknownEffect(StringArraySchema)(rawResolves).pipe(
      Effect.mapError((cause) =>
        restoreError(
          "invalid_backup",
          `Invalid resolves_json in revision ${row.document_id}#${row.revision}`,
          422,
          cause,
        ),
      ),
    );
  });

const validatePromptMetaJson = (row: PromptRecord): Effect.Effect<void, AppError> =>
  parseJson(row.meta_json).pipe(
    Effect.mapError((cause) =>
      restoreError("invalid_backup", `Prompt ${row.id} meta_json is not valid JSON`, 422, cause),
    ),
    Effect.flatMap((parsed) =>
      Predicate.isObject(parsed) && !Arr.isArray(parsed)
        ? Effect.void
        : Effect.fail(
            restoreError("invalid_backup", `Prompt ${row.id} meta_json must be an object`),
          ),
    ),
  );

export interface BackupSummary {
  readonly format: string;
  readonly version: number;
  readonly counts: BackupCounts;
  readonly blobBytes: number;
  readonly inkBytes: number;
  readonly estimatedBytes: number;
}

export interface RestoreResult {
  readonly restored: true;
  readonly format: string;
  readonly version: number;
  readonly counts: BackupCounts;
}

export class WorkspaceBackup extends Context.Service<
  WorkspaceBackup,
  {
    readonly isEmpty: Effect.Effect<boolean, AppError>;
    readonly describe: Effect.Effect<BackupSummary, AppError>;
    readonly backupStream: Effect.Effect<ReadableStream<Uint8Array<ArrayBuffer>>, AppError>;
    readonly restore: (
      body: ReadableStream<Uint8Array>,
      limits?: ZipReadLimits,
    ) => Effect.Effect<RestoreResult, AppError>;
  }
>()("manual/files/backup/WorkspaceBackup", {
  make: Effect.gen(function* () {
    const db = yield* Database;
    const blobs = yield* Blobs;

    yield* attempt(() => dropAbandonedStaging(db));

    // One restore at a time: two would stage the same blob ids. A restore that ends however it
    // ends, its client gone included, releases it; one that dies with the object takes it along.
    const restoring = yield* Semaphore.make(1);

    const blobByteSize = (row: RawBlobMeta): number =>
      Option.getOrElse(blobs.storedSize(row.id), () => row.inline_size);

    const queryBlobMetaPage = (offset: number): ReadonlyArray<BlobRecord> =>
      Arr.map(
        db.all<RawBlobMeta>(
          `SELECT id, mime, sha256, width, height, length(bytes) AS inline_size, created_at
             FROM blobs WHERE ${REFERENCED_BLOBS_WHERE} ORDER BY id LIMIT ? OFFSET ?`,
          PAGE_SIZE,
          offset,
        ),
        (row): BlobRecord => ({
          id: row.id,
          mime: "image/png",
          sha256: row.sha256,
          width: row.width,
          height: row.height,
          bytes: blobByteSize(row),
          created_at: row.created_at,
        }),
      );

    const isEmpty = attempt(() => isWorkspaceEmpty(db));

    const describe = attempt(() => {
      const blobRows = db.all<RawBlobMeta>(
        `SELECT id, mime, sha256, width, height, length(bytes) AS inline_size, created_at
           FROM blobs WHERE ${REFERENCED_BLOBS_WHERE} ORDER BY id`,
      );

      const blobBytes = Arr.reduce(blobRows, 0, (sum, row) => sum + blobByteSize(row));

      const inkBytes = countOf(
        db,
        "SELECT coalesce(sum(length(CAST(ink_json AS BLOB))), 0) AS n FROM prompts WHERE ink_json IS NOT NULL",
      );

      const counts: BackupCounts = {
        sessions: countOf(db, "SELECT count(*) AS n FROM sessions"),
        pageBindings: countOf(db, "SELECT count(*) AS n FROM page_bindings"),
        documents: countOf(db, "SELECT count(*) AS n FROM documents"),
        revisions: countOf(db, "SELECT count(*) AS n FROM revisions"),
        renders: countOf(db, "SELECT count(*) AS n FROM renders"),
        prompts: countOf(db, "SELECT count(*) AS n FROM prompts"),
        blobs: blobRows.length,
        ink: countOf(db, "SELECT count(*) AS n FROM prompts WHERE ink_json IS NOT NULL"),
      };

      return {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        counts,
        blobBytes,
        inkBytes,
        estimatedBytes: blobBytes + inkBytes,
      } satisfies BackupSummary;
    });

    const backupStream = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      const metadata = yield* attempt(() => {
        const tables = [
          measureNdjson("data/sessions.ndjson", (offset) => querySessionPage(db, offset)),
          measureNdjson("data/page_bindings.ndjson", (offset) => queryPageBindingPage(db, offset)),
          measureNdjson("data/documents.ndjson", (offset) => queryDocumentPage(db, offset)),
          measureNdjson("data/revisions.ndjson", (offset) => queryRevisionPage(db, offset)),
          measureNdjson("data/renders.ndjson", (offset) => queryRenderPage(db, offset)),
          measureNdjson("data/prompts.ndjson", (offset) => queryPromptPage(db, offset)),
          measureNdjson("data/blobs.ndjson", (offset) => queryBlobMetaPage(offset)),
        ] as const;

        const inkIds = db.all<{ id: string }>(
          "SELECT id FROM prompts WHERE ink_json IS NOT NULL ORDER BY created_at, id",
        );

        const inkEntries: Array<{
          readonly path: string;
          readonly sha256: string;
          readonly bytes: number;
          readonly id: string;
        }> = [];

        for (const { id } of inkIds) {
          const row = db.get<{ ink_json: string }>("SELECT ink_json FROM prompts WHERE id = ?", id);

          if (row === undefined) continue;

          const bytes = utf8Bytes(row.ink_json);
          const digest = sha256(bytes);

          inkEntries.push({ path: `ink/${id}.json`, sha256: digest, bytes: bytes.byteLength, id });
        }

        const blobRows = db.all<RawBlobMeta>(
          `SELECT id, mime, sha256, width, height, length(bytes) AS inline_size, created_at
             FROM blobs WHERE ${REFERENCED_BLOBS_WHERE} ORDER BY id`,
        );

        const blobEntries = Arr.map(blobRows, (row) => ({
          id: row.id,
          mime: row.mime,
          path: `blobs/${row.id}.png`,
          sha256: row.sha256,
          bytes: blobByteSize(row),
        }));

        const counts: BackupCounts = {
          sessions: tables[0].rows,
          pageBindings: tables[1].rows,
          documents: tables[2].rows,
          revisions: tables[3].rows,
          renders: tables[4].rows,
          prompts: tables[5].rows,
          blobs: tables[6].rows,
          ink: inkEntries.length,
        };

        const manifestEntries = [
          ...Arr.map(tables, (t) => ({ path: t.path, sha256: t.sha256, bytes: t.bytes })),
          ...Arr.map(inkEntries, (i) => ({ path: i.path, sha256: i.sha256, bytes: i.bytes })),
          ...Arr.map(blobEntries, (b) => ({ path: b.path, sha256: b.sha256, bytes: b.bytes })),
        ];

        const manifest: BackupManifest = {
          format: BACKUP_FORMAT,
          version: BACKUP_VERSION,
          createdAt: isoMs(now),
          counts,
          entries: manifestEntries,
        };

        return { tables, inkEntries, blobEntries, manifest };
      });

      const manifestEntry = Stream.succeed<ZipWriteEntry>({
        path: "manifest.json",
        bytes: utf8Bytes(`${encodeJsonSync(metadata.manifest)}\n`),
        compress: true,
      });

      const tableStreams: ReadonlyArray<ZipWriteEntry> = [
        {
          path: "data/sessions.ndjson",
          stream: ndjsonStream((offset) => querySessionPage(db, offset)),
          known: { size: metadata.tables[0].bytes, crc32: metadata.tables[0].crc32 },
        },
        {
          path: "data/page_bindings.ndjson",
          stream: ndjsonStream((offset) => queryPageBindingPage(db, offset)),
          known: { size: metadata.tables[1].bytes, crc32: metadata.tables[1].crc32 },
        },
        {
          path: "data/documents.ndjson",
          stream: ndjsonStream((offset) => queryDocumentPage(db, offset)),
          known: { size: metadata.tables[2].bytes, crc32: metadata.tables[2].crc32 },
        },
        {
          path: "data/revisions.ndjson",
          stream: ndjsonStream((offset) => queryRevisionPage(db, offset)),
          known: { size: metadata.tables[3].bytes, crc32: metadata.tables[3].crc32 },
        },
        {
          path: "data/renders.ndjson",
          stream: ndjsonStream((offset) => queryRenderPage(db, offset)),
          known: { size: metadata.tables[4].bytes, crc32: metadata.tables[4].crc32 },
        },
        {
          path: "data/prompts.ndjson",
          stream: ndjsonStream((offset) => queryPromptPage(db, offset)),
          known: { size: metadata.tables[5].bytes, crc32: metadata.tables[5].crc32 },
        },
        {
          path: "data/blobs.ndjson",
          stream: ndjsonStream((offset) => queryBlobMetaPage(offset)),
          known: { size: metadata.tables[6].bytes, crc32: metadata.tables[6].crc32 },
        },
      ];

      const inkStream = Stream.fromIterable(metadata.inkEntries).pipe(
        Stream.mapEffect(
          (entry) =>
            attempt(() => {
              const row = db.get<{ ink_json: string }>(
                "SELECT ink_json FROM prompts WHERE id = ?",
                entry.id,
              );

              if (row === undefined) {
                throw new AppError({
                  status: 500,
                  code: "backup_inconsistent",
                  message: `Ink for prompt ${entry.id} disappeared during backup`,
                });
              }

              return {
                path: entry.path,
                bytes: utf8Bytes(row.ink_json),
                compress: true,
              } satisfies ZipWriteEntry;
            }),
          { concurrency: 1 },
        ),
      );

      const blobStream = Stream.fromIterable(metadata.blobEntries).pipe(
        Stream.mapEffect(
          (entry) =>
            Effect.gen(function* () {
              const row = yield* attempt(() =>
                db.get<{ id: string; mime: string; inline: Uint8Array }>(
                  "SELECT id, mime, bytes AS inline FROM blobs WHERE id = ?",
                  entry.id,
                ),
              );

              if (row === undefined) {
                return yield* new AppError({
                  status: 500,
                  code: "backup_inconsistent",
                  message: `Blob ${entry.id} disappeared during backup`,
                });
              }

              const loaded = yield* blobs.load(row);

              if (Option.isNone(loaded)) {
                return yield* new AppError({
                  status: 503,
                  code: "blob_store_unavailable",
                  message: `Blob ${entry.id} bytes are missing`,
                });
              }

              const bytes = loaded.value;
              const actualDigest = sha256(bytes);

              if (actualDigest !== entry.sha256 || bytes.byteLength !== entry.bytes) {
                return yield* new AppError({
                  status: 500,
                  code: "backup_inconsistent",
                  message: `Blob ${entry.id} digest or size changed during backup`,
                });
              }

              return { path: entry.path, bytes, compress: false } satisfies ZipWriteEntry;
            }),
          { concurrency: 1 },
        ),
      );

      const entryReadable = yield* Stream.toReadableStreamEffect(
        Stream.concat(
          Stream.concat(manifestEntry, Stream.fromIterable(tableStreams)),
          Stream.concat(inkStream, blobStream),
        ),
      );

      return streamZip(entryReadable);
    }).pipe(Effect.withSpan("WorkspaceBackup.backupStream"));

    const restore = Effect.fn("WorkspaceBackup.restore")(function* (
      body: ReadableStream<Uint8Array>,
      limits: ZipReadLimits = DEFAULT_RESTORE_LIMITS,
    ) {
      const restored = Effect.gen(function* () {
        const emptyBefore = yield* isEmpty;

        if (!emptyBefore) {
          return yield* new AppError({
            status: 409,
            code: "workspace_not_empty",
            message: "Restore is only allowed into an empty workspace",
          });
        }

        const restoreId = newId("rst");

        yield* attempt(() => ensureRestoreStagingTables(db));
        yield* Effect.addFinalizer(() =>
          attempt(() => cleanupStagingTables(db, restoreId)).pipe(Effect.ignore),
        );

        const stateRef = yield* Ref.make<{
          readonly manifest: Option.Option<BackupManifest>;
          readonly manifestIndex: ReadonlyMap<
            string,
            { readonly sha256: string; readonly bytes: number }
          >;
          readonly sessions: ReadonlyArray<SessionRecord>;
          readonly pageBindings: ReadonlyArray<PageBindingRecord>;
          readonly documents: ReadonlyArray<DocumentRecord>;
          readonly revisions: ReadonlyArray<RevisionRecord>;
          readonly renders: ReadonlyArray<RenderRecord>;
          readonly prompts: ReadonlyArray<PromptRecord>;
          readonly blobRecords: ReadonlyArray<BlobRecord>;
        }>({
          manifest: Option.none(),
          manifestIndex: new Map(),
          sessions: [],
          pageBindings: [],
          documents: [],
          revisions: [],
          renders: [],
          prompts: [],
          blobRecords: [],
        });

        const seenEntries = new Map<string, { readonly sha256: string; readonly bytes: number }>();
        const seenTables = new Set<string>();
        const stagedBlobs = new Map<string, StagedBlobMeta>();
        const stagedInkIds = new Set<string>();

        const handleManifest = (entry: ZipReadEntry) =>
          Effect.gen(function* () {
            const text = yield* decodeUtf8(entry.bytes, "manifest.json");

            const parsed = yield* parseJson(text).pipe(
              Effect.mapError((cause) =>
                restoreError("invalid_manifest", "manifest.json is not valid JSON", 422, cause),
              ),
            );

            const decoded = yield* Schema.decodeUnknownEffect(BackupManifestSchema)(parsed).pipe(
              Effect.mapError((cause) =>
                restoreError("invalid_manifest", `manifest.json: ${cause.message}`, 422, cause),
              ),
            );

            if (decoded.format !== BACKUP_FORMAT || decoded.version !== BACKUP_VERSION) {
              return yield* restoreError(
                "unsupported_backup_version",
                `Unsupported backup format ${decoded.format} v${decoded.version}`,
              );
            }

            if (decoded.entries.length + 1 > limits.maxEntries) {
              return yield* restoreError(
                "archive_too_large",
                "Manifest declares too many entries",
                413,
              );
            }

            const index = new Map<string, { readonly sha256: string; readonly bytes: number }>();
            const declaredBytes = Arr.reduce(decoded.entries, 0, (sum, item) => sum + item.bytes);

            if (declaredBytes > limits.maxUncompressedBytes) {
              return yield* restoreError(
                "archive_too_large",
                "Manifest total size exceeds limit",
                413,
              );
            }

            for (const item of decoded.entries) {
              if (item.path === "manifest.json" || !isAllowedBackupPath(item.path)) {
                return yield* restoreError(
                  "invalid_manifest",
                  `Disallowed manifest path: ${item.path}`,
                );
              }

              if (index.has(item.path)) {
                return yield* restoreError(
                  "invalid_manifest",
                  `Duplicate manifest path: ${item.path}`,
                );
              }

              index.set(item.path, { sha256: item.sha256, bytes: item.bytes });
            }

            yield* Ref.update(stateRef, (current) => ({
              ...current,
              manifest: Option.some(decoded),
              manifestIndex: index,
            }));
          });

        const processEntry = (entry: ZipReadEntry) =>
          Effect.gen(function* () {
            if (entry.path === "manifest.json") {
              yield* handleManifest(entry);

              return;
            }

            if (!isAllowedBackupPath(entry.path)) {
              return yield* restoreError(
                "unexpected_archive_entry",
                `Disallowed backup entry: ${entry.path}`,
              );
            }

            const state = yield* Ref.get(stateRef);

            if (Option.isSome(state.manifest)) {
              const expected = state.manifestIndex.get(entry.path);

              if (expected === undefined) {
                return yield* restoreError(
                  "unexpected_archive_entry",
                  `Entry not in manifest: ${entry.path}`,
                );
              }

              if (expected.sha256 !== entry.sha256 || expected.bytes !== entry.size) {
                return yield* restoreError(
                  "digest_mismatch",
                  `Entry ${entry.path} failed SHA-256 or byte size verification`,
                );
              }
            }

            seenEntries.set(entry.path, { sha256: entry.sha256, bytes: entry.size });

            const inkMatch = INK_PATH.exec(entry.path);

            if (inkMatch !== null) {
              const promptId = inkMatch[1] ?? "";
              const inkText = yield* decodeUtf8(entry.bytes, entry.path);

              yield* parseJson(inkText).pipe(
                Effect.mapError((cause) =>
                  restoreError("invalid_backup", `${entry.path} is not valid JSON`, 422, cause),
                ),
              );

              yield* attempt(() =>
                db.run(
                  "INSERT INTO restore_staged_ink (restore_id, prompt_id, ink_json) VALUES (?, ?, ?)",
                  restoreId,
                  promptId,
                  inkText,
                ),
              );
              stagedInkIds.add(promptId);

              return;
            }

            const blobMatch = BLOB_PATH.exec(entry.path);

            if (blobMatch !== null) {
              const blobId = blobMatch[1] ?? "";
              const info = pngInfo(entry.bytes);

              if (Option.isNone(info)) {
                return yield* restoreError("invalid_backup", `${entry.path} is not a valid PNG`);
              }

              const staged = yield* blobs.stageWithId(
                blobId,
                uploadedImage({ bytes: entry.bytes, ...info.value }),
              );

              const inlineStaged = staged.inline.byteLength > 0;

              if (inlineStaged) {
                yield* attempt(() =>
                  db.run(
                    "INSERT INTO restore_staged_blobs (restore_id, id, bytes) VALUES (?, ?, ?)",
                    restoreId,
                    blobId,
                    staged.inline,
                  ),
                );
              }

              stagedBlobs.set(blobId, {
                sha256: entry.sha256,
                bytes: entry.size,
                width: info.value.width,
                height: info.value.height,
                inlineStaged,
              });

              return;
            }

            seenTables.add(entry.path);

            switch (entry.path) {
              case "data/sessions.ndjson": {
                const parsed = yield* parseNdjson(entry.bytes, entry.path, SessionRecordSchema);

                yield* Ref.update(stateRef, (current) => ({ ...current, sessions: parsed }));

                return;
              }

              case "data/page_bindings.ndjson": {
                const parsed = yield* parseNdjson(entry.bytes, entry.path, PageBindingRecordSchema);

                yield* Ref.update(stateRef, (current) => ({ ...current, pageBindings: parsed }));

                return;
              }

              case "data/documents.ndjson": {
                const parsed = yield* parseNdjson(entry.bytes, entry.path, DocumentRecordSchema);

                yield* Ref.update(stateRef, (current) => ({ ...current, documents: parsed }));

                return;
              }

              case "data/revisions.ndjson": {
                const parsed = yield* parseNdjson(entry.bytes, entry.path, RevisionRecordSchema);

                yield* Ref.update(stateRef, (current) => ({ ...current, revisions: parsed }));

                return;
              }

              case "data/renders.ndjson": {
                const parsed = yield* parseNdjson(entry.bytes, entry.path, RenderRecordSchema);

                yield* Ref.update(stateRef, (current) => ({ ...current, renders: parsed }));

                return;
              }

              case "data/prompts.ndjson": {
                const parsed = yield* parseNdjson(entry.bytes, entry.path, PromptRecordSchema);

                yield* Ref.update(stateRef, (current) => ({ ...current, prompts: parsed }));

                return;
              }

              case "data/blobs.ndjson": {
                const parsed = yield* parseNdjson(entry.bytes, entry.path, BlobRecordSchema);

                yield* Ref.update(stateRef, (current) => ({ ...current, blobRecords: parsed }));

                return;
              }

              default:
                return yield* restoreError(
                  "unexpected_archive_entry",
                  `Unexpected backup entry: ${entry.path}`,
                );
            }
          });

        // A client that stops sending without hanging up would otherwise hold the restore forever.
        const watched = yield* Stream.fromReadableStream({
          evaluate: () => body,
          onError: toAppError,
        }).pipe(
          Stream.timeoutOrElse({ duration: RESTORE_IDLE, orElse: () => Stream.fail(stalled()) }),
          Stream.toReadableStreamEffect(),
        );

        yield* Stream.fromReadableStream({
          evaluate: () => zipEntriesStream(watched, limits),
          onError: toAppError,
        }).pipe(Stream.runForEach(processEntry));

        const {
          manifest,
          manifestIndex,
          sessions,
          pageBindings,
          documents,
          revisions,
          renders,
          prompts,
          blobRecords,
        } = yield* Ref.get(stateRef);

        if (Option.isNone(manifest)) {
          return yield* restoreError("missing_manifest", "Backup archive lacks manifest.json");
        }

        const verifiedManifest = manifest.value;

        if (seenEntries.size !== manifestIndex.size) {
          return yield* restoreError(
            "manifest_mismatch",
            "Archive entries do not match manifest.json",
          );
        }

        for (const [path, expected] of manifestIndex) {
          const actual = seenEntries.get(path);

          if (
            actual === undefined ||
            actual.sha256 !== expected.sha256 ||
            actual.bytes !== expected.bytes
          ) {
            return yield* restoreError(
              "digest_mismatch",
              `Manifest verification failed for ${path}`,
            );
          }
        }

        for (const tablePath of DATA_PATHS) {
          if (!seenTables.has(tablePath)) {
            return yield* restoreError(
              "invalid_backup",
              `Missing required backup file ${tablePath}`,
            );
          }
        }

        const { counts } = verifiedManifest;

        if (
          counts.sessions !== sessions.length ||
          counts.pageBindings !== pageBindings.length ||
          counts.documents !== documents.length ||
          counts.revisions !== revisions.length ||
          counts.renders !== renders.length ||
          counts.prompts !== prompts.length ||
          counts.blobs !== blobRecords.length ||
          counts.ink !== stagedInkIds.size
        ) {
          return yield* restoreError(
            "count_mismatch",
            "Backup row counts do not match manifest.counts",
          );
        }

        const sessionIds = new Set<string>();

        for (const row of sessions) {
          if (sessionIds.has(row.id)) {
            return yield* restoreError("invalid_backup", `Duplicate session id ${row.id}`);
          }

          sessionIds.add(row.id);
        }

        const blobIds = new Set<string>();

        if (blobRecords.length !== stagedBlobs.size) {
          return yield* restoreError("invalid_backup", "Blob metadata does not match blob files");
        }

        for (const row of blobRecords) {
          if (blobIds.has(row.id)) {
            return yield* restoreError("invalid_backup", `Duplicate blob id ${row.id}`);
          }

          const staged = stagedBlobs.get(row.id);

          if (
            staged === undefined ||
            staged.sha256 !== row.sha256 ||
            staged.bytes !== row.bytes ||
            staged.width !== row.width ||
            staged.height !== row.height
          ) {
            return yield* restoreError(
              "digest_mismatch",
              `Blob ${row.id} metadata does not match PNG bytes`,
            );
          }

          blobIds.add(row.id);
        }

        for (const row of pageBindings) {
          if (!sessionIds.has(row.session_id)) {
            return yield* restoreError(
              "invalid_backup",
              `page_binding references unknown session ${row.session_id}`,
            );
          }
        }

        const documentIds = new Set<string>();

        for (const row of documents) {
          if (documentIds.has(row.id)) {
            return yield* restoreError("invalid_backup", `Duplicate document id ${row.id}`);
          }

          if (!sessionIds.has(row.session_id)) {
            return yield* restoreError(
              "invalid_backup",
              `Document ${row.id} references unknown session ${row.session_id}`,
            );
          }

          documentIds.add(row.id);
        }

        const revisionKeys = new Set<string>();

        for (const row of revisions) {
          if (!documentIds.has(row.document_id)) {
            return yield* restoreError(
              "invalid_backup",
              `Revision references unknown document ${row.document_id}`,
            );
          }

          const key = `${row.document_id}#${row.revision}`;

          if (revisionKeys.has(key)) {
            return yield* restoreError("invalid_backup", `Duplicate revision ${key}`);
          }

          yield* validateRevisionSource(row);
          revisionKeys.add(key);
        }

        for (const row of documents) {
          if (!revisionKeys.has(`${row.id}#${row.latest_revision}`)) {
            return yield* restoreError(
              "invalid_backup",
              `Document ${row.id} latest_revision ${row.latest_revision} is missing`,
            );
          }
        }

        for (const row of renders) {
          if (!revisionKeys.has(`${row.document_id}#${row.revision}`)) {
            return yield* restoreError(
              "invalid_backup",
              `Render references unknown revision ${row.document_id}#${row.revision}`,
            );
          }

          if (!blobIds.has(row.blob_id)) {
            return yield* restoreError(
              "invalid_backup",
              `Render references unknown blob ${row.blob_id}`,
            );
          }
        }

        const promptIds = new Set<string>();
        const expectedInkIds = new Set<string>();

        for (const row of prompts) {
          if (promptIds.has(row.id)) {
            return yield* restoreError("invalid_backup", `Duplicate prompt id ${row.id}`);
          }

          if (!sessionIds.has(row.session_id)) {
            return yield* restoreError(
              "invalid_backup",
              `Prompt ${row.id} references unknown session ${row.session_id}`,
            );
          }

          if (!blobIds.has(row.image_blob_id)) {
            return yield* restoreError(
              "invalid_backup",
              `Prompt ${row.id} references unknown image blob`,
            );
          }

          if (row.page_blob_id !== null && !blobIds.has(row.page_blob_id)) {
            return yield* restoreError(
              "invalid_backup",
              `Prompt ${row.id} references unknown page blob`,
            );
          }

          if (row.document_id !== null && !documentIds.has(row.document_id)) {
            return yield* restoreError(
              "invalid_backup",
              `Prompt ${row.id} references unknown document`,
            );
          }

          yield* validatePromptMetaJson(row);

          if (row.has_ink) {
            if (!stagedInkIds.has(row.id)) {
              return yield* restoreError(
                "invalid_backup",
                `Prompt ${row.id} declares ink but ink/${row.id}.json is missing`,
              );
            }

            expectedInkIds.add(row.id);
          }

          promptIds.add(row.id);
        }

        if (expectedInkIds.size !== stagedInkIds.size) {
          return yield* restoreError("invalid_backup", "Archive contains unreferenced ink files");
        }

        // Rows must never refer to an image that is gone: whatever happened while the upload ran.
        const elsewhere = Arr.filter(
          Arr.fromIterable(stagedBlobs),
          ([, staged]) => !staged.inlineStaged,
        );

        const gone = yield* blobs.missing(Arr.map(elsewhere, ([id]) => id));

        if (Arr.isReadonlyArrayNonEmpty(gone)) {
          return yield* restoreInterrupted(
            `${gone.length} staged image(s) are gone, ${Arr.headNonEmpty(gone)} first; upload the backup again`,
          );
        }

        const stagedRowCount = stagedBlobs.size - elsewhere.length + stagedInkIds.size;

        yield* attempt(() =>
          db.tx(() => {
            if (!isWorkspaceEmpty(db)) {
              throw new AppError({
                status: 409,
                code: "workspace_not_empty",
                message: "Restore is only allowed into an empty workspace",
              });
            }

            const stagedRows = countOf(
              db,
              `SELECT (SELECT count(*) FROM restore_staged_blobs WHERE restore_id = ?)
                    + (SELECT count(*) FROM restore_staged_ink WHERE restore_id = ?) AS n`,
              restoreId,
              restoreId,
            );

            if (stagedRows !== stagedRowCount) {
              throw restoreInterrupted("The staged upload was cleared; upload the backup again");
            }

            clearUntouchedSample(db);

            const emptyBytes = new Uint8Array(0);

            for (const row of blobRecords) {
              const staged = stagedBlobs.get(row.id);

              if (staged !== undefined && staged.inlineStaged) {
                db.run(
                  `INSERT INTO blobs (id, mime, sha256, width, height, bytes, created_at)
                   SELECT ?, ?, ?, ?, ?, s.bytes, ?
                     FROM restore_staged_blobs s
                    WHERE s.restore_id = ? AND s.id = ?`,
                  row.id,
                  row.mime,
                  row.sha256,
                  row.width,
                  row.height,
                  row.created_at,
                  restoreId,
                  row.id,
                );
              } else {
                db.run(
                  "INSERT INTO blobs (id, mime, sha256, width, height, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                  row.id,
                  row.mime,
                  row.sha256,
                  row.width,
                  row.height,
                  emptyBytes,
                  row.created_at,
                );
              }
            }

            for (const row of sessions) {
              db.run(
                `INSERT INTO sessions (id, project_key, title, thread_id, wake_pending, launch_blocked,
                   wake_owner, wake_linked, agent_state, agent_state_at, created_by, created_at, updated_at)
                 VALUES (?, ?, ?, NULL, 0, 0, NULL, 0, NULL, NULL, ?, ?, ?)`,
                row.id,
                row.project_key,
                row.title,
                row.created_by,
                row.created_at,
                row.updated_at,
              );
            }

            for (const row of pageBindings) {
              db.run(
                "INSERT INTO page_bindings (device_id, page_key, session_id, created_at) VALUES (?, ?, ?, ?)",
                row.device_id,
                row.page_key,
                row.session_id,
                row.created_at,
              );
            }

            for (const row of documents) {
              db.run(
                "INSERT INTO documents (id, session_id, title, latest_revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
                row.id,
                row.session_id,
                row.title,
                row.latest_revision,
                row.created_at,
                row.updated_at,
              );
            }

            for (const row of revisions) {
              db.run(
                `INSERT INTO revisions (document_id, revision, base_revision, source_json, note, resolves_json, merged, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                row.document_id,
                row.revision,
                row.base_revision,
                row.source_json,
                row.note,
                row.resolves_json,
                row.merged,
                row.created_at,
              );
            }

            for (const row of renders) {
              db.run(
                "INSERT INTO renders (document_id, revision, section_id, blob_id) VALUES (?, ?, ?, ?)",
                row.document_id,
                row.revision,
                row.section_id,
                row.blob_id,
              );
            }

            for (const row of prompts) {
              const inkRow = row.has_ink
                ? db.get<{ ink_json: string }>(
                    "SELECT ink_json FROM restore_staged_ink WHERE restore_id = ? AND prompt_id = ?",
                    restoreId,
                    row.id,
                  )
                : undefined;

              db.run(
                `INSERT INTO prompts (id, device_id, client_id, request_hash, session_id, kind, document_id, revision, section_id,
                   meta_json, ink_json, image_blob_id, page_blob_id, status, resolved_revision, device_created_at, created_at, seen_at, resolved_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                row.id,
                row.device_id,
                row.client_id,
                row.request_hash,
                row.session_id,
                row.kind,
                row.document_id,
                row.revision,
                row.section_id,
                row.meta_json,
                inkRow?.ink_json ?? null,
                row.image_blob_id,
                row.page_blob_id,
                row.status,
                row.resolved_revision,
                row.device_created_at,
                row.created_at,
                row.seen_at,
                row.resolved_at,
              );
            }

            cleanupStagingTables(db, restoreId);
          }),
        );

        return {
          restored: true,
          format: verifiedManifest.format,
          version: verifiedManifest.version,
          counts,
        } satisfies RestoreResult;
      }).pipe(Effect.scoped);

      const alone = yield* restoring.withPermitsIfAvailable(1)(restored);

      return yield* Effect.mapError(Effect.fromOption(alone), restoreInProgress);
    });

    return { isEmpty, describe, backupStream, restore };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
