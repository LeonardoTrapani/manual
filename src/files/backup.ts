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
  MutableHashSet,
  Option,
  Predicate,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import {
  Blobs,
  storedBlob,
  type BlobRow,
  type UploadedImage,
  uploadedImage,
} from "../core/blobs.ts";
import { Database, first, type SpaceSql, type SqlNull } from "../core/sql.ts";
import { normalizeSource, parseTypeface } from "../core/document.ts";
import { AppError, attempt, toAppError } from "../core/errors.ts";
import { canonicalJson, createSha256, newId, sha256 } from "../core/ids.ts";
import { parseJson } from "../core/json.ts";
import { NUMBER_RESTORED_REVIEWS } from "../core/reviews.ts";
import { SAMPLE_DOCUMENT, SAMPLE_SOURCES } from "../onboarding/sample.ts";
import { LIMITS, SHA256_HEX } from "../protocol/device.ts";
import { pngInfo } from "../render/png.ts";
import { crc32, utf8Bytes } from "./bytes.ts";
import {
  createReviewChecker,
  ReviewOfPrompt,
  ReviewRecord,
  reviewRecords,
} from "./reviewBackup.ts";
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

/** Byte budget for one SQLite metadata query so large revisions never pile up in memory. */
const QUERY_BYTES = 512 * 1024;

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

const REQUIRED_TABLES = [
  "sessions",
  "page_bindings",
  "documents",
  "revisions",
  "renders",
  "prompts",
  "blobs",
] as const;

/** Tables a backup may leave out: older backups predate them. */
const TABLES = [...REQUIRED_TABLES, "reviews", "pdf_files", "local_files"] as const;

type TableName = (typeof TABLES)[number];

/** The first part of each required table, which every backup has, even empty. */
const DATA_PATHS = Arr.map(REQUIRED_TABLES, (table) => `data/${table}.ndjson`);

/** A metadata part: `data/<table>.ndjson`, then `data/<table>.2.ndjson` and on. */
const DATA_PART =
  /^data\/(sessions|page_bindings|documents|revisions|renders|prompts|blobs|reviews|pdf_files|local_files)(?:\.([2-9]|[1-9][0-9]{1,4}))?\.ndjson$/u;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

const INK_PATH = /^ink\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.json$/u;

/** An image (`.png`) or one piece of an uploaded PDF (`.pdf`). */
const BLOB_PATH = /^blobs\/([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.(png|pdf)$/u;

const PNG_MIME = "image/png";

const PDF_MIME = "application/pdf";

const isAllowedBackupPath = (path: string): boolean =>
  path === "manifest.json" || DATA_PART.test(path) || INK_PATH.test(path) || BLOB_PATH.test(path);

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
  reviews: Schema.optionalKey(NonNegInt),
  pdfFiles: Schema.optionalKey(NonNegInt),
  localFiles: Schema.optionalKey(NonNegInt),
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

const DocumentKindSchema = Schema.Literals(["plan", "pdf", "local"]);

const DocumentRecordSchema = Schema.Struct({
  id: IdString,
  session_id: IdString,
  title: Schema.String,
  /** Left out by backups made before PDF documents: those are all plans. */
  kind: Schema.optionalKey(DocumentKindSchema),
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
  request_hash: Schema.String.check(Schema.isPattern(SHA256_HEX)).pipe(
    Schema.NullOr,
    Schema.optionalKey,
  ),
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
  ...ReviewOfPrompt.fields,
});

const BlobRecordSchema = Schema.Struct({
  id: IdString,
  mime: Schema.Literals([PNG_MIME, PDF_MIME]),
  sha256: Schema.String.check(Schema.isPattern(SHA256_HEX)),
  /** A PDF piece has no size of its own: 0 by 0. */
  width: NonNegInt,
  height: NonNegInt,
  bytes: PosInt,
  created_at: Schema.Finite,
});

/** An uploaded PDF revision, with its stored pieces in order. */
const PdfFileRecordSchema = Schema.Struct({
  document_id: IdString,
  revision: PosInt,
  sha256: Schema.String.check(Schema.isPattern(SHA256_HEX)),
  byte_length: PosInt,
  page_count: Schema.NullOr(PosInt),
  filename: Schema.String,
  created_at: Schema.Finite,
  chunks: Schema.Array(IdString).check(Schema.isMinLength(1)),
});

/** A PDF that stays on the user's tablet: only the pages they confirmed were ever sent. */
const LocalFileRecordSchema = Schema.Struct({
  document_id: IdString,
  device_id: Schema.String,
  sha256: Schema.String.check(Schema.isPattern(SHA256_HEX)),
  page_count: PosInt,
  created_at: Schema.Finite,
});

type SessionRecord = typeof SessionRecordSchema.Type;

type PageBindingRecord = typeof PageBindingRecordSchema.Type;

type DocumentRecord = typeof DocumentRecordSchema.Type;

type RevisionRecord = typeof RevisionRecordSchema.Type;

type RenderRecord = typeof RenderRecordSchema.Type;

type PromptRecord = typeof PromptRecordSchema.Type;

type BlobRecord = typeof BlobRecordSchema.Type;

type PdfFileRecord = typeof PdfFileRecordSchema.Type;

type LocalFileRecord = typeof LocalFileRecordSchema.Type;

// ------------------------------------------------------------------ empty workspace check

type CountRow = {
  readonly n: number;
};

const countOf = (db: SpaceSql, sql: string, ...params: ReadonlyArray<string | number>): number =>
  Number(first(db.sql.exec<CountRow>(sql, ...params))?.n ?? 0);

const SAMPLE_AUTHOR = "sample";

/** The sample as this or an earlier release published it: an untouched one is still the sample. */
const SAMPLE_SOURCE_CANONICALS = Arr.map(SAMPLE_SOURCES, (sample) =>
  canonicalJson(normalizeSource(sample.title, sample.sections)),
);

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const canonicalizeJson = (text: string): Option.Option<string> =>
  Option.map(decodeUnknownJson(text), canonicalJson);

type WorkspaceRestoreState =
  | { readonly kind: "empty" }
  | {
      readonly kind: "untouched_sample";
      readonly sessionId: string;
      readonly documentId: string;
    }
  | { readonly kind: "non_empty" };

/**
 * Classifies whether a workspace may accept a restore. Only a completely empty workspace or the
 * exact untouched seed (the sample document, at its seed revision, with no notes, as the only
 * document in its session and nothing else in the workspace) is eligible.
 */
const workspaceRestoreState = (db: SpaceSql): WorkspaceRestoreState => {
  if (countOf(db, "SELECT count(*) AS n FROM prompts") > 0) return { kind: "non_empty" };

  if (countOf(db, "SELECT count(*) AS n FROM page_bindings") > 0) return { kind: "non_empty" };

  if (countOf(db, "SELECT count(*) AS n FROM reviews") > 0) return { kind: "non_empty" };

  const totalSessions = countOf(db, "SELECT count(*) AS n FROM sessions");
  const totalDocs = countOf(db, "SELECT count(*) AS n FROM documents");
  const totalRevisions = countOf(db, "SELECT count(*) AS n FROM revisions");
  const totalRenders = countOf(db, "SELECT count(*) AS n FROM renders");

  if (totalSessions === 0 && totalDocs === 0 && totalRevisions === 0 && totalRenders === 0) {
    return { kind: "empty" };
  }

  if (totalSessions !== 1 || totalDocs !== 1 || totalRevisions !== 1) {
    return { kind: "non_empty" };
  }

  const session = first(
    db.sql.exec<{
      readonly id: string;
      readonly created_by: string;
      readonly thread_id: string | SqlNull;
    }>("SELECT id, created_by, thread_id FROM sessions LIMIT 1"),
  );

  if (session === undefined || session.created_by !== SAMPLE_AUTHOR || session.thread_id !== null) {
    return { kind: "non_empty" };
  }

  const doc = first(
    db.sql.exec<{
      readonly id: string;
      readonly session_id: string;
      readonly title: string;
      readonly latest_revision: number;
    }>("SELECT id, session_id, title, latest_revision FROM documents LIMIT 1"),
  );

  if (
    doc === undefined ||
    doc.session_id !== session.id ||
    doc.title !== SAMPLE_DOCUMENT.title ||
    doc.latest_revision !== 1
  ) {
    return { kind: "non_empty" };
  }

  const rev = first(
    db.sql.exec<{
      readonly document_id: string;
      readonly revision: number;
      readonly base_revision: number | SqlNull;
      readonly source_json: string;
      readonly note: string | SqlNull;
      readonly resolves_json: string;
      readonly merged: number;
    }>(
      `SELECT document_id, revision, base_revision, source_json, note, resolves_json, merged
       FROM revisions LIMIT 1`,
    ),
  );

  if (
    rev === undefined ||
    rev.document_id !== doc.id ||
    rev.revision !== 1 ||
    rev.base_revision !== null ||
    rev.note !== null ||
    rev.resolves_json !== "[]" ||
    rev.merged !== 0
  ) {
    return { kind: "non_empty" };
  }

  const revCanonical = canonicalizeJson(rev.source_json);

  if (Option.isNone(revCanonical) || !Arr.contains(SAMPLE_SOURCE_CANONICALS, revCanonical.value)) {
    return { kind: "non_empty" };
  }

  const foreignRenders = countOf(
    db,
    "SELECT count(*) AS n FROM renders WHERE document_id != ? OR revision != 1",
    doc.id,
  );

  if (foreignRenders > 0) return { kind: "non_empty" };

  return { kind: "untouched_sample", sessionId: session.id, documentId: doc.id };
};

/** True when the workspace holds no user data (an untouched sample document does not count). */
export const isWorkspaceEmpty = (db: SpaceSql): boolean =>
  workspaceRestoreState(db).kind !== "non_empty";

const clearUntouchedSample = (
  db: SpaceSql,
  sample: Extract<WorkspaceRestoreState, { readonly kind: "untouched_sample" }>,
): void => {
  const renderBlobs = db.sql
    .exec<{ blob_id: string }>(
      "SELECT blob_id FROM renders WHERE document_id = ?",
      sample.documentId,
    )
    .toArray();

  db.sql.exec("DELETE FROM review_files WHERE document_id = ?", sample.documentId);
  db.sql.exec("DELETE FROM renders WHERE document_id = ?", sample.documentId);
  db.sql.exec("DELETE FROM revisions WHERE document_id = ?", sample.documentId);
  db.sql.exec("DELETE FROM documents WHERE id = ?", sample.documentId);

  for (const row of renderBlobs) {
    db.sql.exec("DELETE FROM blobs WHERE id = ?", row.blob_id);
  }

  db.sql.exec("DELETE FROM sessions WHERE id = ?", sample.sessionId);
};

// ------------------------------------------------------------------ backup queries

const REFERENCED_BLOBS_WHERE = `
  id IN (
    SELECT image_blob_id FROM prompts
    UNION
    SELECT page_blob_id FROM prompts WHERE page_blob_id IS NOT NULL
    UNION
    SELECT blob_id FROM renders
    UNION
    SELECT blob_id FROM pdf_chunks
  )
`;

type RawBlobMeta = {
  readonly id: string;
  readonly mime: string;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly inline_size: number;
  readonly created_at: number;
};

type RawPromptExportRow = {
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
  readonly review_id: string | SqlNull;
  readonly review_page: number | SqlNull;
};

const rowCap = (limit: number, maxBytes: number, approxRowBytes = 512): number =>
  Math.max(1, Math.min(limit, Math.floor(maxBytes / approxRowBytes)));

const querySessionPage = (
  db: SpaceSql,
  offset: number,
  limit: number,
  maxBytes: number,
): ReadonlyArray<SessionRecord> =>
  db.sql
    .exec<SessionRecord>(
      "SELECT id, project_key, title, created_by, created_at, updated_at FROM sessions ORDER BY created_at, id LIMIT ? OFFSET ?",
      rowCap(limit, maxBytes),
      offset,
    )
    .toArray();

const queryPageBindingPage = (
  db: SpaceSql,
  offset: number,
  limit: number,
  maxBytes: number,
): ReadonlyArray<PageBindingRecord> =>
  db.sql
    .exec<PageBindingRecord>(
      "SELECT device_id, page_key, session_id, created_at FROM page_bindings ORDER BY device_id, page_key LIMIT ? OFFSET ?",
      rowCap(limit, maxBytes),
      offset,
    )
    .toArray();

const queryDocumentPage = (
  db: SpaceSql,
  offset: number,
  limit: number,
  maxBytes: number,
): ReadonlyArray<DocumentRecord> =>
  db.sql
    .exec<DocumentRecord>(
      "SELECT id, session_id, title, kind, latest_revision, created_at, updated_at FROM documents ORDER BY created_at, id LIMIT ? OFFSET ?",
      rowCap(limit, maxBytes),
      offset,
    )
    .toArray();

const queryRevisionPage = (
  db: SpaceSql,
  offset: number,
  limit: number,
  maxBytes: number,
): ReadonlyArray<RevisionRecord> =>
  db.sql
    .exec<RevisionRecord>(
      `WITH page AS (
       SELECT rowid, document_id, revision,
              length(CAST(source_json AS BLOB))
                + coalesce(length(CAST(note AS BLOB)), 0)
                + length(CAST(resolves_json AS BLOB))
                + coalesce(length(CAST(request_hash AS BLOB)), 0) + 256 AS approx_bytes
         FROM revisions
        ORDER BY document_id, revision
        LIMIT ? OFFSET ?
     ),
     sized AS (
       SELECT rowid,
              row_number() OVER (ORDER BY document_id, revision) AS rn,
              sum(approx_bytes) OVER (
                ORDER BY document_id, revision
                ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
              ) AS running_bytes
         FROM page
     )
     SELECT r.document_id, r.revision, r.base_revision, r.source_json, r.note, r.resolves_json, r.merged, r.created_at, r.request_hash
       FROM revisions r
       JOIN sized s ON s.rowid = r.rowid
      WHERE s.rn = 1 OR s.running_bytes <= ?
      ORDER BY s.rn`,
      limit,
      offset,
      maxBytes,
    )
    .toArray();

const queryRenderPage = (
  db: SpaceSql,
  offset: number,
  limit: number,
  maxBytes: number,
): ReadonlyArray<RenderRecord> =>
  db.sql
    .exec<RenderRecord>(
      "SELECT document_id, revision, section_id, blob_id FROM renders ORDER BY document_id, revision, section_id LIMIT ? OFFSET ?",
      rowCap(limit, maxBytes),
      offset,
    )
    .toArray();

const decodeChunkIds = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const queryPdfFilePage = (
  db: SpaceSql,
  offset: number,
  limit: number,
  maxBytes: number,
): ReadonlyArray<PdfFileRecord> =>
  Arr.map(
    db.sql
      .exec<Omit<PdfFileRecord, "chunks"> & { readonly chunks_json: string }>(
        `SELECT f.document_id, f.revision, f.sha256, f.byte_length, f.page_count, f.filename, f.created_at,
              (SELECT json_group_array(c.blob_id) FROM
                 (SELECT blob_id FROM pdf_chunks
                   WHERE document_id = f.document_id AND revision = f.revision ORDER BY part) c
              ) AS chunks_json
         FROM pdf_files f ORDER BY f.document_id, f.revision LIMIT ? OFFSET ?`,
        rowCap(limit, maxBytes),
        offset,
      )
      .toArray(),
    ({ chunks_json, ...row }): PdfFileRecord => ({
      ...row,
      chunks: Option.getOrElse(decodeChunkIds(chunks_json), (): ReadonlyArray<string> => []),
    }),
  );

const queryLocalFilePage = (
  db: SpaceSql,
  offset: number,
  limit: number,
  maxBytes: number,
): ReadonlyArray<LocalFileRecord> =>
  db.sql
    .exec<LocalFileRecord>(
      `SELECT document_id, device_id, sha256, page_count, created_at FROM local_files
      WHERE ${RESTORABLE_LOCAL_FILE} ORDER BY created_at, document_id LIMIT ? OFFSET ?`,
      rowCap(limit, maxBytes),
      offset,
    )
    .toArray();

/**
 * A local file row a restore takes: its digest is 64 lowercase hex digits. Reviews now refuse any
 * other, but a row written before they did would make the whole backup unrestorable, so the backup
 * leaves it out. It only ties a tablet's file to its document; its document stays.
 */
const RESTORABLE_LOCAL_FILE = "length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'";

const queryPromptPage = (
  db: SpaceSql,
  offset: number,
  limit: number,
  maxBytes: number,
): ReadonlyArray<PromptRecord> =>
  Arr.map(
    db.sql
      .exec<RawPromptExportRow>(
        `WITH page AS (
         SELECT rowid, created_at,
                length(CAST(meta_json AS BLOB)) + 512 AS approx_bytes
           FROM prompts
          ORDER BY created_at, rowid
          LIMIT ? OFFSET ?
       ),
       sized AS (
         SELECT rowid,
                row_number() OVER (ORDER BY created_at, rowid) AS rn,
                sum(approx_bytes) OVER (
                  ORDER BY created_at, rowid
                  ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                ) AS running_bytes
           FROM page
       )
       SELECT p.id, p.device_id, p.client_id, p.request_hash, p.session_id, p.kind, p.document_id, p.revision, p.section_id,
              p.meta_json, CASE WHEN p.ink_json IS NOT NULL THEN 1 ELSE 0 END AS has_ink,
              p.image_blob_id, p.page_blob_id, p.status, p.resolved_revision, p.device_created_at, p.created_at, p.seen_at, p.resolved_at,
              p.review_id, p.review_page
         FROM prompts p
         JOIN sized s ON s.rowid = p.rowid
        WHERE s.rn = 1 OR s.running_bytes <= ?
        ORDER BY s.rn`,
        limit,
        offset,
        maxBytes,
      )
      .toArray(),
    (row): PromptRecord => ({ ...row, has_ink: row.has_ink === 1 }),
  );

interface MeasuredNdjson {
  readonly path: string;
  readonly sha256: string;
  readonly crc32: number;
  readonly bytes: number;
  readonly rows: number;
}

/**
 * Text of one metadata entry before a table continues in the next part (`data/<table>.2.ndjson`, and
 * so on). A restore holds one entry at a time, and accepts up to `MAX_METADATA_BYTES` each: one row
 * is far smaller (a document comes in MCP bodies of at most 2 MiB).
 */
const PART_BYTES = 4 * MIB;

interface MeasuredPart extends MeasuredNdjson {
  /** Offset of the part's first row in its table. */
  readonly firstRow: number;
}

const partPath = (table: string, index: number) =>
  index === 0 ? `data/${table}.ndjson` : `data/${table}.${index + 1}.ndjson`;

type FetchTablePage<A extends Schema.Json> = (
  offset: number,
  limit: number,
  maxBytes: number,
) => ReadonlyArray<A>;

const measureParts = <A extends Schema.Json>(
  table: string,
  fetchPage: FetchTablePage<A>,
): ReadonlyArray<MeasuredPart> => {
  const parts: Array<MeasuredPart> = [];
  let hash = createSha256();
  let runningCrc = 0;
  let bytes = 0;
  let rows = 0;
  let firstRow = 0;
  let offset = 0;

  const close = () => {
    parts.push({
      path: partPath(table, parts.length),
      sha256: hash.digest("hex"),
      crc32: runningCrc,
      bytes,
      rows,
      firstRow,
    });
    hash = createSha256();
    runningCrc = 0;
    bytes = 0;
    firstRow += rows;
    rows = 0;
  };

  for (;;) {
    const page = fetchPage(offset, PAGE_SIZE, QUERY_BYTES);

    if (page.length === 0) break;

    for (const row of page) {
      const line = utf8Bytes(`${encodeJsonSync(row)}\n`);

      if (rows > 0 && bytes + line.byteLength > PART_BYTES) close();

      hash.update(line);
      runningCrc = crc32(line, runningCrc);
      bytes += line.byteLength;
      rows += 1;
    }

    offset += page.length;
  }

  close();

  return parts;
};

/** The rows of one part, pulled strictly on demand and capped by remaining rows and bytes. */
const ndjsonStream = <A extends Schema.Json>(
  fetchPage: FetchTablePage<A>,
  part: MeasuredPart,
): ReadableStream<Uint8Array<ArrayBuffer>> => {
  let offset = part.firstRow;
  let remainingRows = part.rows;
  let remainingBytes = part.bytes;

  return new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      pull(controller) {
        if (remainingRows === 0) {
          controller.close();

          return;
        }

        const limit = Math.min(PAGE_SIZE, remainingRows);
        const budget = Math.min(QUERY_BYTES, Math.max(1, remainingBytes));
        const page = fetchPage(offset, limit, budget);

        if (page.length === 0) {
          controller.close();

          return;
        }

        const lines = Arr.join(
          Arr.map(page, (row) => `${encodeJsonSync(row)}\n`),
          "",
        );

        const chunk = utf8Bytes(lines);

        controller.enqueue(chunk);
        offset += page.length;
        remainingRows -= page.length;
        remainingBytes = Math.max(0, remainingBytes - chunk.byteLength);
      },
    },
    { highWaterMark: 0 },
  );
};

// ------------------------------------------------------------------ restore helpers

const restoreError = (code: string, message: string, status = 422, cause?: unknown): AppError =>
  new AppError({ status, code, message, cause });

const decodeUtf8 = (bytes: Uint8Array, label: string): Effect.Effect<string, AppError> =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
    catch: (cause) => restoreError("invalid_backup", `${label} is not valid UTF-8`, 422, cause),
  });

const ensureRestoreStagingTables = (db: SpaceSql): void => {
  db.sql.exec(`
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
    CREATE TABLE IF NOT EXISTS restore_staged_rows (
      restore_id TEXT NOT NULL,
      tbl TEXT NOT NULL,
      ord INTEGER NOT NULL,
      json TEXT NOT NULL,
      PRIMARY KEY (restore_id, tbl, ord)
    );
  `);
};

const cleanupStagingTables = (db: SpaceSql, restoreId: string): void => {
  db.sql.exec("DELETE FROM restore_staged_blobs WHERE restore_id = ?", restoreId);
  db.sql.exec("DELETE FROM restore_staged_ink WHERE restore_id = ?", restoreId);
  db.sql.exec("DELETE FROM restore_staged_rows WHERE restore_id = ?", restoreId);
};

/** Staged rows read back per query. */
const STAGED_PAGE = 200;

/** Where each line of an NDJSON part starts and ends, and its number. */
const ndjsonLines = (bytes: Uint8Array) => {
  const lines: Array<{ readonly start: number; readonly end: number; readonly line: number }> = [];
  let start = 0;

  while (start < bytes.byteLength) {
    const newline = bytes.indexOf(0x0a, start);
    const end = newline === -1 ? bytes.byteLength : newline;

    lines.push({ start, end, line: lines.length + 1 });
    start = end + 1;
  }

  return lines;
};

/** Shared restore lock and active restore ids kept across service rebuilds (reconfiguration). */
export interface RestoreLeaseState {
  readonly restoring: Semaphore.Semaphore;
  readonly activeIds: MutableHashSet.MutableHashSet<string>;
}

export const makeRestoreLease = (): RestoreLeaseState => ({
  restoring: Semaphore.makeUnsafe(1),
  activeIds: MutableHashSet.empty<string>(),
});

export class RestoreLease extends Context.Service<RestoreLease, RestoreLeaseState>()(
  "manual/files/backup/RestoreLease",
) {}

/**
 * Rows a restore staged before the object died with it. Active restore ids (carried across
 * service rebuilds via RestoreLease) are preserved; everything else is left over and removed.
 */
const dropAbandonedStaging = (
  db: SpaceSql,
  activeIds: MutableHashSet.MutableHashSet<string>,
): void => {
  const tables = db.sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('restore_staged_blobs', 'restore_staged_ink', 'restore_staged_rows')",
    )
    .toArray();

  const active = Arr.fromIterable(activeIds);

  if (active.length === 0) {
    Arr.forEach(tables, ({ name }) => db.sql.exec(`DELETE FROM ${name}`));

    return;
  }

  const kept = canonicalJson(active);

  Arr.forEach(tables, ({ name }) =>
    db.sql.exec(
      `DELETE FROM ${name} WHERE restore_id NOT IN (SELECT value FROM json_each(?))`,
      kept,
    ),
  );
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

type StagedBlobMeta = {
  readonly sha256: string;
  readonly bytes: number;
  readonly mime: typeof PNG_MIME | typeof PDF_MIME;
  readonly width: number;
  readonly height: number;
  readonly inlineStaged: boolean;
};

const SourceEnvelope = Schema.Struct({
  title: Schema.optionalKey(Schema.Unknown),
  sections: Schema.optionalKey(Schema.Unknown),
  typeface: Schema.optionalKey(Schema.Unknown),
});

const StringArraySchema = Schema.Array(Schema.String);

/**
 * Checks a revision's text and notes. True when the revision has no sections: a PDF document's,
 * whose content is the file itself, which only such a document may have.
 */
const validateRevisionSource = (row: RevisionRecord): Effect.Effect<boolean, AppError> =>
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

    const sectionless = Arr.isArray(envelope.sections) && envelope.sections.length === 0;

    if (sectionless) {
      if (!Predicate.isString(envelope.title) || Str.isEmpty(Str.trim(envelope.title))) {
        return yield* restoreError(
          "invalid_backup",
          `Revision ${row.document_id}#${row.revision} has no title`,
        );
      }
    } else {
      yield* attempt(
        () => (parseTypeface(envelope), normalizeSource(envelope.title, envelope.sections)),
      );
    }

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

    return sectionless;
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
  /** The archive's metadata files: sessions, documents with every revision's text, notes. */
  readonly metadataBytes: number;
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

    // One restore at a time: two would stage the same blob ids. When provided via RestoreLease
    // (such as across SpaceHost reconfiguration), the lock and active restore ids survive rebuilds.
    const maybeLease = yield* Effect.serviceOption(RestoreLease);
    const { activeIds, restoring } = Option.getOrElse(maybeLease, makeRestoreLease);

    yield* attempt(() => dropAbandonedStaging(db, activeIds));

    const blobByteSize = (row: RawBlobMeta): number =>
      Option.getOrElse(blobs.storedSize(row.id), () => row.inline_size);

    const queryBlobMetaPage = (
      offset: number,
      limit: number,
      maxBytes: number,
    ): ReadonlyArray<BlobRecord> =>
      Arr.map(
        db.sql
          .exec<RawBlobMeta>(
            `SELECT id, mime, sha256, width, height, length(bytes) AS inline_size, created_at
             FROM blobs WHERE ${REFERENCED_BLOBS_WHERE} ORDER BY id LIMIT ? OFFSET ?`,
            rowCap(limit, maxBytes),
            offset,
          )
          .toArray(),
        (row): BlobRecord => ({
          id: row.id,
          mime: row.mime === PDF_MIME ? PDF_MIME : PNG_MIME,
          sha256: row.sha256,
          width: row.width,
          height: row.height,
          bytes: blobByteSize(row),
          created_at: row.created_at,
        }),
      );

    /** Every metadata table, in archive order, with the bounded pages it is read in. */
    const tableSources: ReadonlyArray<{
      readonly table: TableName;
      readonly fetch: FetchTablePage<Schema.Json>;
    }> = [
      {
        table: "sessions",
        fetch: (offset, limit, maxBytes) => querySessionPage(db, offset, limit, maxBytes),
      },
      {
        table: "page_bindings",
        fetch: (offset, limit, maxBytes) => queryPageBindingPage(db, offset, limit, maxBytes),
      },
      {
        table: "documents",
        fetch: (offset, limit, maxBytes) => queryDocumentPage(db, offset, limit, maxBytes),
      },
      {
        table: "revisions",
        fetch: (offset, limit, maxBytes) => queryRevisionPage(db, offset, limit, maxBytes),
      },
      {
        table: "renders",
        fetch: (offset, limit, maxBytes) => queryRenderPage(db, offset, limit, maxBytes),
      },
      {
        table: "prompts",
        fetch: (offset, limit, maxBytes) => queryPromptPage(db, offset, limit, maxBytes),
      },
      { table: "blobs", fetch: queryBlobMetaPage },
      {
        table: "reviews",
        fetch: (offset, limit, maxBytes) => reviewRecords(db, offset, limit, maxBytes),
      },
      {
        table: "pdf_files",
        fetch: (offset, limit, maxBytes) => queryPdfFilePage(db, offset, limit, maxBytes),
      },
      {
        table: "local_files",
        fetch: (offset, limit, maxBytes) => queryLocalFilePage(db, offset, limit, maxBytes),
      },
    ];

    const measureTables = () =>
      Arr.flatMap(tableSources, ({ table, fetch }) =>
        Arr.map(measureParts(table, fetch), (part) => ({ ...part, table, fetch })),
      );

    const isEmpty = attempt(() => isWorkspaceEmpty(db));

    const describe = attempt(() => {
      const blobRows = db.sql
        .exec<RawBlobMeta>(
          `SELECT id, mime, sha256, width, height, length(bytes) AS inline_size, created_at
           FROM blobs WHERE ${REFERENCED_BLOBS_WHERE} ORDER BY id`,
        )
        .toArray();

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
        reviews: countOf(db, "SELECT count(*) AS n FROM reviews WHERE state = 'submitted'"),
        pdfFiles: countOf(db, "SELECT count(*) AS n FROM pdf_files"),
        localFiles: countOf(
          db,
          `SELECT count(*) AS n FROM local_files WHERE ${RESTORABLE_LOCAL_FILE}`,
        ),
      };

      const metadataBytes = Arr.reduce(measureTables(), 0, (sum, part) => sum + part.bytes);

      return {
        format: BACKUP_FORMAT,
        version: BACKUP_VERSION,
        counts,
        blobBytes,
        inkBytes,
        metadataBytes,
        estimatedBytes: blobBytes + inkBytes + metadataBytes,
      } satisfies BackupSummary;
    });

    const backupStream = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      const metadata = yield* attempt(() => {
        const tables = measureTables();

        const inkIds = db.sql
          .exec<{ id: string }>(
            "SELECT id FROM prompts WHERE ink_json IS NOT NULL ORDER BY created_at, id",
          )
          .toArray();

        const inkEntries: Array<{
          readonly path: string;
          readonly sha256: string;
          readonly bytes: number;
          readonly id: string;
        }> = [];

        for (const { id } of inkIds) {
          const row = first(
            db.sql.exec<{ ink_json: string }>("SELECT ink_json FROM prompts WHERE id = ?", id),
          );

          if (row === undefined) continue;

          const bytes = utf8Bytes(row.ink_json);
          const digest = sha256(bytes);

          inkEntries.push({ path: `ink/${id}.json`, sha256: digest, bytes: bytes.byteLength, id });
        }

        const blobRows = db.sql
          .exec<RawBlobMeta>(
            `SELECT id, mime, sha256, width, height, length(bytes) AS inline_size, created_at
             FROM blobs WHERE ${REFERENCED_BLOBS_WHERE} ORDER BY id`,
          )
          .toArray();

        const blobEntries = Arr.map(blobRows, (row) => ({
          id: row.id,
          mime: row.mime,
          path: `blobs/${row.id}.${row.mime === PDF_MIME ? "pdf" : "png"}`,
          sha256: row.sha256,
          bytes: blobByteSize(row),
        }));

        const rowsOf = (table: TableName) =>
          Arr.reduce(
            Arr.filter(tables, (part) => part.table === table),
            0,
            (sum, part) => sum + part.rows,
          );

        const counts: BackupCounts = {
          sessions: rowsOf("sessions"),
          pageBindings: rowsOf("page_bindings"),
          documents: rowsOf("documents"),
          revisions: rowsOf("revisions"),
          renders: rowsOf("renders"),
          prompts: rowsOf("prompts"),
          blobs: rowsOf("blobs"),
          ink: inkEntries.length,
          reviews: rowsOf("reviews"),
          pdfFiles: rowsOf("pdf_files"),
          localFiles: rowsOf("local_files"),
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

      const tableStreams = Stream.fromIterable(metadata.tables).pipe(
        Stream.rechunk(1),
        Stream.mapEffect(
          (part) =>
            Effect.sync((): ZipWriteEntry => ({
              path: part.path,
              stream: ndjsonStream(part.fetch, part),
              known: { size: part.bytes, crc32: part.crc32 },
            })),
          { concurrency: 1 },
        ),
      );

      const inkStream = Stream.fromIterable(metadata.inkEntries).pipe(
        Stream.rechunk(1),
        Stream.mapEffect(
          (entry) =>
            attempt(() => {
              const row = first(
                db.sql.exec<{ ink_json: string }>(
                  "SELECT ink_json FROM prompts WHERE id = ?",
                  entry.id,
                ),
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
        Stream.rechunk(1),
        Stream.mapEffect(
          (entry) =>
            Effect.gen(function* () {
              const row = yield* attempt(() =>
                first(
                  db.sql.exec<BlobRow>(
                    "SELECT id, mime, bytes AS inline FROM blobs WHERE id = ?",
                    entry.id,
                  ),
                ),
              );

              if (row === undefined) {
                return yield* new AppError({
                  status: 500,
                  code: "backup_inconsistent",
                  message: `Blob ${entry.id} disappeared during backup`,
                });
              }

              const loaded = yield* blobs.load(storedBlob(row));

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
          Stream.concat(manifestEntry, tableStreams),
          Stream.concat(inkStream, blobStream),
        ),
        { strategy: { highWaterMark: 0 } },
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

        // Marked active before registering cleanupStagingTables so cleanup runs while active.
        yield* Effect.acquireRelease(
          Effect.sync(() => MutableHashSet.add(activeIds, restoreId)),
          () => Effect.sync(() => MutableHashSet.remove(activeIds, restoreId)),
        );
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
        }>({
          manifest: Option.none(),
          manifestIndex: new Map(),
        });

        const seenEntries = new Map<string, { readonly sha256: string; readonly bytes: number }>();
        const seenTables = new Set<string>();
        const stagedBlobs = new Map<string, StagedBlobMeta>();
        const stagedInkIds = new Set<string>();
        const stagedRows = new Map<TableName, number>();
        const sectionlessRevisions = new Set<string>();

        /**
         * Validates each row of a metadata part as it arrives and stages it in SQLite: memory holds
         * one part and one row, however large the workspace. The staged text is the decoded row
         * encoded again, so SQL reads exactly what was validated.
         */
        const stageLines = <S extends Schema.Top & Schema.Decoder<unknown>>(
          table: TableName,
          entry: ZipReadEntry,
          schema: S,
          check: (row: S["Type"]) => Effect.Effect<void, AppError> = () => Effect.void,
        ) =>
          Effect.forEach(
            ndjsonLines(entry.bytes),
            ({ start, end, line }) =>
              Effect.gen(function* () {
                const text = yield* decodeUtf8(entry.bytes.subarray(start, end), entry.path);

                if (text.length === 0) return;

                const parsed = yield* parseJson(text).pipe(
                  Effect.mapError((cause) =>
                    restoreError(
                      "invalid_backup",
                      `${entry.path}:${line} is not valid JSON`,
                      422,
                      cause,
                    ),
                  ),
                );

                const row = yield* Schema.decodeEffect(schema)(parsed).pipe(
                  Effect.mapError((cause) =>
                    restoreError(
                      "invalid_backup",
                      `${entry.path}:${line}: ${cause.message}`,
                      422,
                      cause,
                    ),
                  ),
                );

                yield* check(row);

                const ord = (stagedRows.get(table) ?? 0) + 1;

                stagedRows.set(table, ord);
                yield* attempt(() =>
                  db.sql.exec(
                    "INSERT INTO restore_staged_rows (restore_id, tbl, ord, json) VALUES (?, ?, ?, ?)",
                    restoreId,
                    table,
                    ord,
                    canonicalJson(row),
                  ),
                );
              }),
            { concurrency: 1, discard: true },
          );

        const stageTable = (table: TableName, entry: ZipReadEntry) => {
          switch (table) {
            case "sessions":
              return stageLines(table, entry, SessionRecordSchema);
            case "page_bindings":
              return stageLines(table, entry, PageBindingRecordSchema);
            case "documents":
              return stageLines(table, entry, DocumentRecordSchema);
            case "revisions":
              return stageLines(table, entry, RevisionRecordSchema, (row) =>
                validateRevisionSource(row).pipe(
                  Effect.map((sectionless) => {
                    if (sectionless) sectionlessRevisions.add(`${row.document_id}#${row.revision}`);
                  }),
                ),
              );
            case "renders":
              return stageLines(table, entry, RenderRecordSchema);
            case "prompts":
              return stageLines(table, entry, PromptRecordSchema, validatePromptMetaJson);
            case "blobs":
              return stageLines(table, entry, BlobRecordSchema);
            case "reviews":
              return stageLines(table, entry, ReviewRecord);
            case "pdf_files":
              return stageLines(table, entry, PdfFileRecordSchema);
            case "local_files":
              return stageLines(table, entry, LocalFileRecordSchema);
          }
        };

        /** Runs `f` on every staged row of `table`, bounded by both row count and `QUERY_BYTES`. */
        const eachStaged = <S extends Schema.Top & Schema.Decoder<unknown>>(
          table: TableName,
          schema: S,
          f: (row: S["Type"]) => Effect.Effect<void, AppError>,
        ): Effect.Effect<void, AppError> => {
          const total = stagedRows.get(table) ?? 0;

          const step = (afterOrd: number): Effect.Effect<void, AppError> =>
            afterOrd >= total
              ? Effect.void
              : Effect.gen(function* () {
                  const rows = yield* attempt(() =>
                    db.sql
                      .exec<{ readonly ord: number; readonly json: string }>(
                        `WITH page AS (
                         SELECT ord, length(CAST(json AS BLOB)) + 64 AS approx_bytes
                           FROM restore_staged_rows
                          WHERE restore_id = ? AND tbl = ? AND ord > ?
                          ORDER BY ord
                          LIMIT ?
                       ),
                       sized AS (
                         SELECT ord,
                                row_number() OVER (ORDER BY ord) AS rn,
                                sum(approx_bytes) OVER (
                                  ORDER BY ord
                                  ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
                                ) AS running_bytes
                           FROM page
                       )
                       SELECT r.ord, r.json
                         FROM restore_staged_rows r
                         JOIN sized s ON s.ord = r.ord
                        WHERE r.restore_id = ? AND r.tbl = ?
                          AND (s.rn = 1 OR s.running_bytes <= ?)
                        ORDER BY s.rn`,
                        restoreId,
                        table,
                        afterOrd,
                        STAGED_PAGE,
                        restoreId,
                        table,
                        QUERY_BYTES,
                      )
                      .toArray(),
                  );

                  const last = Arr.last(rows);

                  if (Option.isNone(last)) return undefined;

                  const nextOrd = last.value.ord;

                  yield* Effect.forEach(
                    rows,
                    ({ json }) =>
                      Effect.flatMap(
                        Effect.mapError(
                          Schema.decodeEffect(Schema.fromJsonString(schema))(json),
                          (cause) =>
                            restoreError(
                              "invalid_backup",
                              `Staged ${table} row: ${cause.message}`,
                              422,
                              cause,
                            ),
                        ),
                        f,
                      ),
                    { concurrency: 1, discard: true },
                  );

                  return nextOrd;
                }).pipe(Effect.flatMap((next) => (next === undefined ? Effect.void : step(next))));

          return step(0);
        };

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

        /**
         * Stages one image of the archive. The release it registers lives until the restore ends
         * and keeps its caller's frame: called from here, that frame holds no archive entry, so
         * each image is freed once written instead of all of them staying alive until commit.
         */
        const stageImage = (blobId: string, image: UploadedImage) =>
          blobs.stageWithId(blobId, image);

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
                db.sql.exec(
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
              const isPdfPiece = blobMatch[2] === "pdf";

              const info = isPdfPiece ? Option.some({ width: 0, height: 0 }) : pngInfo(entry.bytes);

              if (Option.isNone(info)) {
                return yield* restoreError("invalid_backup", `${entry.path} is not a valid PNG`);
              }

              if (stagedBlobs.has(blobId)) {
                return yield* restoreError("invalid_backup", `Duplicate blob file for ${blobId}`);
              }

              const mime = isPdfPiece ? PDF_MIME : PNG_MIME;

              const staged = yield* stageImage(
                blobId,
                uploadedImage({ bytes: entry.bytes, ...info.value, mime }),
              );

              const inlineStaged = staged.inline.byteLength > 0;

              if (inlineStaged) {
                yield* attempt(() =>
                  db.sql.exec(
                    "INSERT INTO restore_staged_blobs (restore_id, id, bytes) VALUES (?, ?, ?)",
                    restoreId,
                    blobId,
                    staged.inline,
                  ),
                );
              }

              stagedBlobs.set(blobId, {
                mime,
                sha256: entry.sha256,
                bytes: entry.size,
                width: info.value.width,
                height: info.value.height,
                inlineStaged,
              });

              return;
            }

            const part = DATA_PART.exec(entry.path);
            const table = Arr.findFirst(TABLES, (name) => name === part?.[1]);

            if (part === null || Option.isNone(table)) {
              return yield* restoreError(
                "unexpected_archive_entry",
                `Unexpected backup entry: ${entry.path}`,
              );
            }

            if (part[2] === undefined) seenTables.add(entry.path);

            yield* stageTable(table.value, entry);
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

        const { manifest, manifestIndex } = yield* Ref.get(stateRef);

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
        const staged = (table: TableName) => stagedRows.get(table) ?? 0;

        if (
          counts.sessions !== staged("sessions") ||
          counts.pageBindings !== staged("page_bindings") ||
          counts.documents !== staged("documents") ||
          counts.revisions !== staged("revisions") ||
          counts.renders !== staged("renders") ||
          counts.prompts !== staged("prompts") ||
          counts.blobs !== staged("blobs") ||
          counts.ink !== stagedInkIds.size ||
          (counts.reviews ?? 0) !== staged("reviews") ||
          (counts.pdfFiles ?? 0) !== staged("pdf_files") ||
          (counts.localFiles ?? 0) !== staged("local_files")
        ) {
          return yield* restoreError(
            "count_mismatch",
            "Backup row counts do not match manifest.counts",
          );
        }

        const sessionIds = new Set<string>();

        yield* eachStaged("sessions", SessionRecordSchema, (row) =>
          sessionIds.has(row.id)
            ? Effect.fail(restoreError("invalid_backup", `Duplicate session id ${row.id}`))
            : Effect.sync(() => sessionIds.add(row.id)),
        );

        /** Images, which renders and notes may name; PDF pieces only belong to their file. */
        const blobIds = new Set<string>();
        const pdfBlobIds = new Set<string>();

        if (staged("blobs") !== stagedBlobs.size) {
          return yield* restoreError("invalid_backup", "Blob metadata does not match blob files");
        }

        yield* eachStaged("blobs", BlobRecordSchema, (row) =>
          Effect.gen(function* () {
            if (blobIds.has(row.id)) {
              return yield* restoreError("invalid_backup", `Duplicate blob id ${row.id}`);
            }

            const file = stagedBlobs.get(row.id);

            if (
              file === undefined ||
              file.mime !== row.mime ||
              (row.mime === PNG_MIME && (row.width < 1 || row.height < 1)) ||
              file.sha256 !== row.sha256 ||
              file.bytes !== row.bytes ||
              file.width !== row.width ||
              file.height !== row.height
            ) {
              return yield* restoreError(
                "digest_mismatch",
                `Blob ${row.id} metadata does not match its file`,
              );
            }

            if (row.mime === PDF_MIME) pdfBlobIds.add(row.id);
            else blobIds.add(row.id);
          }),
        );

        yield* eachStaged("page_bindings", PageBindingRecordSchema, (row) =>
          sessionIds.has(row.session_id)
            ? Effect.void
            : Effect.fail(
                restoreError(
                  "invalid_backup",
                  `page_binding references unknown session ${row.session_id}`,
                ),
              ),
        );

        const documentIds = new Set<string>();
        const documentKinds = new Map<string, typeof DocumentKindSchema.Type>();

        yield* eachStaged("documents", DocumentRecordSchema, (row) =>
          Effect.gen(function* () {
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
            documentKinds.set(row.id, row.kind ?? "plan");
          }),
        );

        const revisionKeys = new Set<string>();
        const pdfDocumentRevisions: Array<string> = [];
        const revisionRequestHashes = new Set<string>();

        yield* eachStaged("revisions", RevisionRecordSchema, (row) =>
          Effect.gen(function* () {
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

            revisionKeys.add(key);

            const isPlan = documentKinds.get(row.document_id) === "plan";

            if (documentKinds.get(row.document_id) === "pdf") pdfDocumentRevisions.push(key);

            if (isPlan === sectionlessRevisions.has(key)) {
              return yield* restoreError(
                "invalid_backup",
                isPlan
                  ? `Revision ${key} of a plan has no sections`
                  : `Revision ${key} of a PDF document has sections`,
              );
            }

            if (row.request_hash !== undefined && row.request_hash !== null) {
              const hashKey = `${row.document_id}#${row.request_hash}`;

              if (revisionRequestHashes.has(hashKey)) {
                return yield* restoreError(
                  "invalid_backup",
                  `Duplicate revision request_hash for ${row.document_id}`,
                );
              }

              revisionRequestHashes.add(hashKey);
            }
          }),
        );

        yield* eachStaged("documents", DocumentRecordSchema, (row) =>
          revisionKeys.has(`${row.id}#${row.latest_revision}`)
            ? Effect.void
            : Effect.fail(
                restoreError(
                  "invalid_backup",
                  `Document ${row.id} latest_revision ${row.latest_revision} is missing`,
                ),
              ),
        );

        yield* eachStaged("renders", RenderRecordSchema, (row) =>
          Effect.gen(function* () {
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
          }),
        );

        /** One staged piece's bytes: inline in the staging table, or where the blobs live. */
        const stagedPiece = (id: string) =>
          Effect.gen(function* () {
            const inline = stagedBlobs.get(id)?.inlineStaged === true;

            const bytes = inline
              ? yield* attempt(() =>
                  Option.map(
                    Option.fromUndefinedOr(
                      first(
                        db.sql.exec<{ readonly bytes: ArrayBuffer }>(
                          "SELECT bytes FROM restore_staged_blobs WHERE restore_id = ? AND id = ?",
                          restoreId,
                          id,
                        ),
                      ),
                    ),
                    // SQLite gives a BLOB as an ArrayBuffer of its own.
                    (row) => new Uint8Array(row.bytes),
                  ),
                )
              : yield* blobs.load({ id, mime: PDF_MIME, inline: new Uint8Array(0) });

            return yield* Option.match(bytes, {
              onNone: () =>
                restoreInterrupted(`Staged PDF piece ${id} is gone; upload the backup again`),
              onSome: Effect.succeed,
            });
          });

        /** The SHA-256 of a PDF's pieces streamed in order, one piece in memory at a time. */
        const pdfDigest = (pieces: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const hash = createSha256();

            yield* Effect.forEach(
              pieces,
              (id) => Effect.map(stagedPiece(id), (bytes) => hash.update(bytes)),
              { concurrency: 1, discard: true },
            );

            return hash.digest("hex");
          });

        const pdfRevisions = new Set<string>();
        const claimedPieces = new Set<string>();

        yield* eachStaged("pdf_files", PdfFileRecordSchema, (row) =>
          Effect.gen(function* () {
            const key = `${row.document_id}#${row.revision}`;

            if (!revisionKeys.has(key) || documentKinds.get(row.document_id) !== "pdf") {
              return yield* restoreError(
                "invalid_backup",
                `PDF file ${key} is not of a PDF document's revision`,
              );
            }

            if (pdfRevisions.has(key)) {
              return yield* restoreError("invalid_backup", `Duplicate PDF file ${key}`);
            }

            pdfRevisions.add(key);

            const unclaimed = Arr.findFirst(
              row.chunks,
              (piece) => !pdfBlobIds.has(piece) || claimedPieces.has(piece),
            );

            if (Option.isSome(unclaimed) || new Set(row.chunks).size !== row.chunks.length) {
              return yield* restoreError(
                "invalid_backup",
                `PDF file ${key} names a missing or shared piece`,
              );
            }

            Arr.forEach(row.chunks, (piece) => claimedPieces.add(piece));

            const total = Arr.reduce(
              row.chunks,
              0,
              (sum, piece) => sum + (stagedBlobs.get(piece)?.bytes ?? 0),
            );

            if (total !== row.byte_length) {
              return yield* restoreError(
                "digest_mismatch",
                `PDF file ${key} pieces add up to ${total} bytes, not ${row.byte_length}`,
              );
            }

            // The pieces, in their order, must be the file its digest names: reordered pieces
            // add up to the same length but would be served as corrupt bytes under that digest.
            const digest = yield* pdfDigest(row.chunks);

            if (digest !== row.sha256) {
              return yield* restoreError(
                "digest_mismatch",
                `PDF file ${key}: its pieces in order do not match its SHA-256`,
              );
            }
          }),
        );

        if (claimedPieces.size !== pdfBlobIds.size) {
          return yield* restoreError("invalid_backup", "Archive contains unreferenced PDF pieces");
        }

        const fileless = Arr.findFirst(pdfDocumentRevisions, (key) => !pdfRevisions.has(key));

        if (Option.isSome(fileless)) {
          return yield* restoreError(
            "invalid_backup",
            `PDF revision ${fileless.value} has no file`,
          );
        }

        const localDocuments = new Set<string>();
        const localFiles = new Set<string>();

        yield* eachStaged("local_files", LocalFileRecordSchema, (row) =>
          Effect.gen(function* () {
            const fileKey = `${row.device_id}#${row.sha256}`;

            if (documentKinds.get(row.document_id) !== "local") {
              return yield* restoreError(
                "invalid_backup",
                `Local file ${row.document_id} is not of a local document`,
              );
            }

            if (localDocuments.has(row.document_id) || localFiles.has(fileKey)) {
              return yield* restoreError(
                "invalid_backup",
                `Duplicate local file ${row.document_id}`,
              );
            }

            localDocuments.add(row.document_id);
            localFiles.add(fileKey);
          }),
        );

        const reviewCheck = createReviewChecker(revisionKeys);

        yield* eachStaged("reviews", ReviewRecord, reviewCheck.addReview);

        const promptIds = new Set<string>();
        const expectedInkIds = new Set<string>();

        yield* eachStaged("prompts", PromptRecordSchema, (row) =>
          Effect.gen(function* () {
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

            if (row.has_ink) {
              if (!stagedInkIds.has(row.id)) {
                return yield* restoreError(
                  "invalid_backup",
                  `Prompt ${row.id} declares ink but ink/${row.id}.json is missing`,
                );
              }

              expectedInkIds.add(row.id);
            }

            yield* reviewCheck.checkPrompt(row);

            promptIds.add(row.id);
          }),
        );

        yield* reviewCheck.finish();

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

        const expectedInlineBlobs = stagedBlobs.size - elsewhere.length;

        const expectedTableCounts: ReadonlyArray<readonly [TableName, number]> = [
          ["sessions", counts.sessions],
          ["page_bindings", counts.pageBindings],
          ["documents", counts.documents],
          ["revisions", counts.revisions],
          ["renders", counts.renders],
          ["prompts", counts.prompts],
          ["blobs", counts.blobs],
          ["reviews", counts.reviews ?? 0],
          ["pdf_files", counts.pdfFiles ?? 0],
          ["local_files", counts.localFiles ?? 0],
        ];

        const expectedTotalMetadata = Arr.reduce(
          expectedTableCounts,
          0,
          (sum, [, expected]) => sum + expected,
        );

        yield* attempt(() =>
          db.transactionSync(() => {
            const restoreState = workspaceRestoreState(db);

            if (restoreState.kind === "non_empty") {
              throw new AppError({
                status: 409,
                code: "workspace_not_empty",
                message: "Restore is only allowed into an empty workspace",
              });
            }

            for (const [table, expected] of expectedTableCounts) {
              const actual = countOf(
                db,
                "SELECT count(*) AS n FROM restore_staged_rows WHERE restore_id = ? AND tbl = ?",
                restoreId,
                table,
              );

              if (actual !== expected) {
                throw restoreInterrupted(
                  `Staged ${table} count mismatch (expected ${expected}, found ${actual}); upload the backup again`,
                );
              }
            }

            const actualTotalMetadata = countOf(
              db,
              "SELECT count(*) AS n FROM restore_staged_rows WHERE restore_id = ?",
              restoreId,
            );

            if (actualTotalMetadata !== expectedTotalMetadata) {
              throw restoreInterrupted(
                `Staged metadata count mismatch (expected ${expectedTotalMetadata}, found ${actualTotalMetadata}); upload the backup again`,
              );
            }

            const actualInlineBlobs = countOf(
              db,
              "SELECT count(*) AS n FROM restore_staged_blobs WHERE restore_id = ?",
              restoreId,
            );

            if (actualInlineBlobs !== expectedInlineBlobs) {
              throw restoreInterrupted(
                `Staged image count mismatch (expected ${expectedInlineBlobs}, found ${actualInlineBlobs}); upload the backup again`,
              );
            }

            const actualInk = countOf(
              db,
              "SELECT count(*) AS n FROM restore_staged_ink WHERE restore_id = ?",
              restoreId,
            );

            if (actualInk !== counts.ink) {
              throw restoreInterrupted(
                `Staged ink count mismatch (expected ${counts.ink}, found ${actualInk}); upload the backup again`,
              );
            }

            if (restoreState.kind === "untouched_sample") {
              clearUntouchedSample(db, restoreState);
            }

            const field = (name: string) => `json_extract(r.json, '$.${name}')`;

            const fields = (names: ReadonlyArray<string>) => Arr.join(Arr.map(names, field), ", ");

            const fromStaged = (table: TableName) =>
              `FROM restore_staged_rows r WHERE r.restore_id = ? AND r.tbl = '${table}' ORDER BY r.ord`;

            // Every value was validated row by row; SQL copies them in archive order.
            db.sql.exec(
              `INSERT INTO blobs (id, mime, sha256, width, height, bytes, created_at)
               SELECT ${fields(["id", "mime", "sha256", "width", "height"])},
                      coalesce((SELECT s.bytes FROM restore_staged_blobs s
                                 WHERE s.restore_id = r.restore_id AND s.id = ${field("id")}), X''),
                      ${field("created_at")}
               ${fromStaged("blobs")}`,
              restoreId,
            );

            db.sql.exec(
              `INSERT INTO sessions (id, project_key, title, created_by, created_at, updated_at)
               SELECT ${fields(["id", "project_key", "title", "created_by", "created_at", "updated_at"])}
               ${fromStaged("sessions")}`,
              restoreId,
            );

            db.sql.exec(
              `INSERT INTO page_bindings (device_id, page_key, session_id, created_at)
               SELECT ${fields(["device_id", "page_key", "session_id", "created_at"])}
               ${fromStaged("page_bindings")}`,
              restoreId,
            );

            db.sql.exec(
              `INSERT INTO documents (id, session_id, title, kind, latest_revision, created_at, updated_at)
               SELECT ${fields(["id", "session_id", "title"])}, coalesce(${field("kind")}, 'plan'),
                      ${fields(["latest_revision", "created_at", "updated_at"])}
               ${fromStaged("documents")}`,
              restoreId,
            );

            db.sql.exec(
              `INSERT INTO revisions (document_id, revision, base_revision, source_json, note, resolves_json, merged, created_at, request_hash)
               SELECT ${fields(["document_id", "revision", "base_revision", "source_json", "note", "resolves_json", "merged", "created_at", "request_hash"])}
               ${fromStaged("revisions")}`,
              restoreId,
            );

            db.sql.exec(
              `INSERT INTO pdf_files (document_id, revision, sha256, byte_length, page_count, filename, created_at)
               SELECT ${fields(["document_id", "revision", "sha256", "byte_length", "page_count", "filename", "created_at"])}
               ${fromStaged("pdf_files")}`,
              restoreId,
            );

            db.sql.exec(
              `INSERT INTO pdf_chunks (document_id, revision, part, blob_id)
               SELECT ${fields(["document_id", "revision"])}, c.key, c.value
                 FROM restore_staged_rows r, json_each(r.json, '$.chunks') c
                WHERE r.restore_id = ? AND r.tbl = 'pdf_files'
                ORDER BY r.ord, c.key`,
              restoreId,
            );

            db.sql.exec(
              `INSERT INTO local_files (document_id, device_id, sha256, page_count, created_at)
               SELECT ${fields(["document_id", "device_id", "sha256", "page_count", "created_at"])}
               ${fromStaged("local_files")}`,
              restoreId,
            );

            db.sql.exec(
              `INSERT INTO renders (document_id, revision, section_id, blob_id)
               SELECT ${fields(["document_id", "revision", "section_id", "blob_id"])}
               ${fromStaged("renders")}`,
              restoreId,
            );

            db.sql.exec(
              `INSERT INTO reviews
                 (id, device_id, client_id, request_hash, state, document_id, session_id, revision,
                  file_sha256, page_count, pages_map_json, expected_json, unreadable_json,
                  cleared_json, device_created_at, created_at, updated_at, submitted_at, submitted_seq,
                  erasures_seen_at)
               SELECT ${fields(["id", "device_id", "client_id", "request_hash", "state", "document_id", "session_id", "revision", "file_sha256", "page_count", "pages_map_json", "expected_json", "unreadable_json"])},
                      coalesce(${field("cleared_json")}, '[]'),
                      ${fields(["device_created_at", "created_at", "updated_at", "submitted_at", "submitted_seq", "erasures_seen_at"])}
               ${fromStaged("reviews")}`,
              restoreId,
            );
            // Restored reviews take places in the submission order after every one given here, in
            // the order the backup kept.
            db.sql.exec(NUMBER_RESTORED_REVIEWS);

            db.sql.exec(
              `INSERT INTO prompts (id, device_id, client_id, request_hash, session_id, kind, document_id, revision, section_id,
                 meta_json, ink_json, image_blob_id, page_blob_id, status, resolved_revision, device_created_at, created_at, seen_at, resolved_at,
                 review_id, review_page)
               SELECT ${fields(["id", "device_id", "client_id", "request_hash", "session_id", "kind", "document_id", "revision", "section_id", "meta_json"])},
                      CASE WHEN ${field("has_ink")} THEN
                        (SELECT i.ink_json FROM restore_staged_ink i
                          WHERE i.restore_id = r.restore_id AND i.prompt_id = ${field("id")})
                      END,
                      ${fields(["image_blob_id", "page_blob_id", "status", "resolved_revision", "device_created_at", "created_at", "seen_at", "resolved_at", "review_id", "review_page"])}
               ${fromStaged("prompts")}`,
              restoreId,
            );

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
