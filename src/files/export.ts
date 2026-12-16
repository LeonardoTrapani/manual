// Document export service: clean PDF, annotated PDF (inline full-page notes, provably aligned
// lasso overlays, captioned fallback pages) and full document ZIP archive. All outputs stream one
// section / one blob at a time with bounded memory.

import {
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  pipe,
  Result,
  Schema,
  Stream,
} from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { Blobs, uploadedImage } from "../core/blobs.ts";
import { Database, type Db, type SqlNull } from "../core/db.ts";
import { parseBody, typefaceOf, type Section, type Typeface } from "../core/document.ts";
import { AppError, attempt, notFound } from "../core/errors.ts";
import { canonicalJson } from "../core/ids.ts";
import { jsonText, parseJson } from "../core/json.ts";
import { Repository } from "../core/store.ts";
import { pngInfo, type PngInfo } from "../render/png.ts";
import { Rasterizer } from "../render/rasterizer.ts";
import { layoutSection } from "../render/render.ts";
import { utf8Bytes } from "./bytes.ts";
import { streamPdf, type PdfOverlay, type PdfPageSpec } from "./pdf.ts";
import { pngContainsBaseContent } from "./pngCodec.ts";
import { streamZip, type ZipWriteEntry, type ZipWrittenEntry } from "./zip.ts";

interface ExportPromptRow {
  readonly id: string;
  readonly device_id: string;
  readonly client_id: string;
  readonly session_id: string;
  readonly kind: "page" | "lasso";
  readonly document_id: string | SqlNull;
  readonly revision: number | SqlNull;
  readonly section_id: string | SqlNull;
  readonly meta_json: string;
  readonly ink_json: string | SqlNull;
  readonly image_blob_id: string;
  readonly page_blob_id: string | SqlNull;
  readonly status: string;
  readonly resolved_revision: number | SqlNull;
  readonly device_created_at: string | SqlNull;
  readonly created_at: number;
  readonly seen_at: number | SqlNull;
  readonly resolved_at: number | SqlNull;
}

interface StoredRevisionRow {
  readonly document_id: string;
  readonly revision: number;
  readonly base_revision: number | SqlNull;
  readonly source_json: string;
  readonly note: string | SqlNull;
  readonly resolves_json: string;
  readonly merged: number;
  readonly created_at: number;
}

const StoredPromptMeta = Schema.Struct({
  page: Schema.Struct({
    fileKind: Schema.Literals(["NOTE", "DOC"]),
    page: Schema.Finite,
    width: Schema.optional(Schema.Finite),
    height: Schema.optional(Schema.Finite),
  }),
  rect: Schema.NullOr(
    Schema.Struct({
      x: Schema.Finite,
      y: Schema.Finite,
      width: Schema.Finite,
      height: Schema.Finite,
    }),
  ),
  text: Schema.NullOr(Schema.String),
});

type ParsedPromptMeta = typeof StoredPromptMeta.Type;

const decodePromptMeta = Schema.decodeUnknownOption(Schema.fromJsonString(StoredPromptMeta));

const StringArrayFromJson = Schema.String.pipe(Schema.Array, Schema.fromJsonString);

const isoMs = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms));

const isoOptionalMs = (ms: number | SqlNull): string | SqlNull => (ms === null ? null : isoMs(ms));

/**
 * Proves that a lasso `rect` lives in the exact 1:1 pixel coordinate space of the clean section
 * PNG (Nomad/plugin page 0 template tile drawn at origin with identical width and non-clipped rect).
 * Returns false on any ambiguity so ink is never placed in a guessed position.
 */
export const canOverlayLasso = (
  meta: ParsedPromptMeta,
  lassoInfo: PngInfo,
  sectionInfo: PngInfo,
): boolean => {
  const { page, rect } = meta;

  if (rect === null) return false;

  if (page.fileKind !== "NOTE" || page.page !== 0) return false;

  if (page.width === undefined || page.height === undefined) return false;

  if (page.width !== sectionInfo.width || page.height <= 0) return false;

  if (rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0) return false;

  if (
    rect.x + rect.width > sectionInfo.width ||
    rect.y + rect.height > sectionInfo.height ||
    rect.y + rect.height > page.height
  ) {
    return false;
  }

  if (lassoInfo.width > page.width || lassoInfo.height > page.height) return false;

  const rectAspect = rect.width / rect.height;
  const imgAspect = lassoInfo.width / lassoInfo.height;

  return Math.abs(imgAspect - rectAspect) / Math.max(rectAspect, 0.001) <= 0.05;
};

/** Safe ASCII slug for Content-Disposition filenames. */
const safeFileSlug = (title: string): string => {
  const slug = pipe(
    Str.normalize("NFKD")(title),
    Str.replace(/[\u0300-\u036f]/gu, ""),
    Str.replace(/[^A-Za-z0-9]+/gu, "-"),
    Str.replace(/^-+|-+$/gu, ""),
    Str.slice(0, 48),
    Str.toLowerCase,
  );

  return slug.length > 0 ? slug : "document";
};

const captionLinesForNote = (
  note: ExportPromptRow,
  meta: Option.Option<ParsedPromptMeta>,
  revision: number,
  sectionLabel: string,
): ReadonlyArray<string> => {
  const created = isoMs(note.created_at);

  const lines: Array<string> = [
    `Note ${note.id} (${note.kind}, ${note.status}) · ${sectionLabel} · rev ${revision} · ${created}`,
  ];

  if (Option.isSome(meta)) {
    const { page, rect, text } = meta.value;

    const sizeInfo =
      page.width !== undefined && page.height !== undefined
        ? ` (${page.width}x${page.height})`
        : "";

    lines.push(`Captured from ${page.fileKind} page ${page.page}${sizeInfo}`);

    if (rect !== null) {
      lines.push(
        `Selection rect: x=${Math.round(rect.x)}, y=${Math.round(rect.y)}, w=${Math.round(rect.width)}, h=${Math.round(rect.height)}`,
      );
    }

    if (text !== null) {
      const trimmed = Str.trim(text);

      if (trimmed.length > 0) lines.push(`Text: ${Str.slice(0, 240)(trimmed)}`);
    }
  }

  return lines;
};

const isFullPageAlignedToSection = (
  meta: Option.Option<ParsedPromptMeta>,
  fullInfo: PngInfo,
  sectionInfo: PngInfo,
): boolean =>
  Option.exists(
    meta,
    ({ page }) =>
      page.fileKind === "NOTE" &&
      page.page === 0 &&
      fullInfo.width === sectionInfo.width &&
      fullInfo.height >= sectionInfo.height,
  );

const revisionPrompts = (db: Db, documentId: string, revision: number) =>
  db.all<ExportPromptRow>(
    "SELECT * FROM prompts WHERE document_id = ? AND revision = ? ORDER BY created_at, rowid",
    documentId,
    revision,
  );

const documentPrompts = (db: Db, documentId: string, revisions: ReadonlyArray<number>) => {
  const rows = db.all<ExportPromptRow>(
    "SELECT * FROM prompts WHERE document_id = ? ORDER BY created_at, rowid",
    documentId,
  );

  if (revisions.length === 0) return rows;
  const allowed = new Set(revisions);

  return Arr.filter(rows, (row) => row.revision === null || allowed.has(row.revision));
};

export type PdfVariant = "clean" | "annotated";

export interface DocumentExportSummary {
  readonly documentId: string;
  readonly title: string;
  readonly revision: number;
  readonly latestRevision: number;
  readonly revisions: ReadonlyArray<number>;
  readonly sectionCount: number;
  readonly noteCountForRevision: number;
  readonly totalNoteCount: number;
  readonly cleanFilename: string;
  readonly annotatedFilename: string;
  readonly archiveFilename: string;
  readonly cachedCleanBytes: number;
  readonly cachedAnnotatedBytes: number;
  readonly cachedArchiveBytes: number;
}

export class DocumentExporter extends Context.Service<
  DocumentExporter,
  {
    readonly describe: (
      documentId: string,
      revision?: number,
    ) => Effect.Effect<DocumentExportSummary, AppError>;
    readonly pdfStream: (
      documentId: string,
      revision: number,
      variant: PdfVariant,
    ) => Effect.Effect<ReadableStream<Uint8Array<ArrayBuffer>>, AppError>;
    readonly archiveStream: (
      documentId: string,
      onlyRevision?: number,
    ) => Effect.Effect<ReadableStream<Uint8Array<ArrayBuffer>>, AppError>;
  }
>()("manual/files/export/DocumentExporter", {
  make: Effect.gen(function* () {
    const db = yield* Database;
    const store = yield* Repository;
    const blobs = yield* Blobs;
    const rasterizer = yield* Rasterizer;

    const loadBlobRequired = (blobId: string): Effect.Effect<Uint8Array, AppError> =>
      Effect.gen(function* () {
        const row = yield* attempt(() => Option.fromUndefinedOr(store.getBlob(blobId)));

        if (Option.isNone(row)) {
          return yield* new AppError({
            status: 404,
            code: "not_found",
            message: `Blob ${blobId} not found`,
          });
        }

        const loaded = yield* blobs.load(row.value);

        if (Option.isNone(loaded)) {
          return yield* new AppError({
            status: 503,
            code: "blob_store_unavailable",
            message: `Stored bytes for blob ${blobId} are missing`,
          });
        }

        return loaded.value;
      });

    const loadEmbeddedImages = (body: string, sessionId: string) =>
      Effect.gen(function* () {
        const ids = Arr.filterMap(parseBody(body), (block) =>
          block.type === "image" ? Result.succeed(block.annotationId) : Result.failVoid,
        );

        const pairs = yield* Effect.forEach(
          Arr.dedupe(ids),
          (id) =>
            Effect.gen(function* () {
              const row = yield* attempt(() =>
                Option.fromUndefinedOr(store.annotationImage(id, sessionId)),
              );

              const bytes = yield* Effect.transposeOption(Option.map(row, blobs.load));

              return [id, Option.flatten(bytes)] as const;
            }),
          { concurrency: 1 },
        );

        return new Map<string, Option.Option<Uint8Array>>(pairs);
      });

    const cacheSectionRender = (
      documentId: string,
      revision: number,
      sectionId: string,
      png: Uint8Array,
    ) =>
      Option.match(pngInfo(png), {
        onNone: () => Effect.void,
        onSome: (info) =>
          blobs.stage(uploadedImage({ bytes: png, ...info })).pipe(
            Effect.flatMap((blob) =>
              attempt(() => store.putRender(documentId, revision, sectionId, blob)),
            ),
            Effect.scoped,
            Effect.catch((error) => Effect.logWarning("manual: export render not cached", error)),
          ),
      });

    const sectionPngAndText = (params: {
      readonly documentId: string;
      readonly revision: number;
      readonly docTitle: string;
      readonly typeface: Typeface;
      readonly sessionId: string;
      readonly section: Section;
    }) =>
      Effect.gen(function* () {
        const { docTitle, documentId, revision, section, sessionId, typeface } = params;
        const embedded = yield* loadEmbeddedImages(section.body, sessionId);

        const lookupImage = (id: string) =>
          Option.fromUndefinedOr(embedded.get(id)).pipe(Option.flatten, Option.getOrNull);

        const layout = layoutSection(
          { docTitle, documentId, revision, typeface, section, annotationImage: lookupImage },
          "monospace",
        );

        const cachedRow = yield* attempt(() =>
          Option.fromUndefinedOr(store.getRender(documentId, revision, section.id)),
        );

        const cachedBytes = yield* Effect.transposeOption(Option.map(cachedRow, blobs.load)).pipe(
          Effect.map(Option.flatten),
        );

        if (Option.isSome(cachedBytes)) {
          return { png: cachedBytes.value, textRuns: layout.textRuns };
        }

        const rendered = yield* rasterizer.sectionPng({
          docTitle,
          documentId,
          revision,
          typeface,
          section,
          annotationImage: lookupImage,
        });

        yield* cacheSectionRender(documentId, revision, section.id, rendered);

        return { png: rendered, textRuns: layout.textRuns };
      });

    const sectionAnnotatedPages = (params: {
      readonly documentId: string;
      readonly revision: number;
      readonly docTitle: string;
      readonly typeface: Typeface;
      readonly sessionId: string;
      readonly section: Section;
      readonly notes: ReadonlyArray<ExportPromptRow>;
    }): Effect.Effect<ReadonlyArray<PdfPageSpec>, AppError> =>
      Effect.gen(function* () {
        const { notes, revision, section } = params;
        const base = yield* sectionPngAndText(params);

        if (notes.length === 0) {
          return [{ kind: "image", png: base.png, textRuns: base.textRuns }];
        }

        const sectionInfo = Option.getOrElse(pngInfo(base.png), () => ({
          width: 1404,
          height: 1872,
        }));

        const fullPageNotes: Array<ExportPromptRow> = [];
        const overlays: Array<PdfOverlay> = [];

        const appendedLassos: Array<{
          readonly note: ExportPromptRow;
          readonly meta: Option.Option<ParsedPromptMeta>;
          readonly png: Uint8Array;
        }> = [];

        for (const note of notes) {
          if (note.kind === "page" || note.page_blob_id !== null) {
            fullPageNotes.push(note);
            continue;
          }

          const lassoPng = yield* loadBlobRequired(note.image_blob_id);
          const lassoInfo = pngInfo(lassoPng);
          const parsedMeta = decodePromptMeta(note.meta_json);

          if (
            Option.isSome(parsedMeta) &&
            Option.isSome(lassoInfo) &&
            parsedMeta.value.rect !== null &&
            canOverlayLasso(parsedMeta.value, lassoInfo.value, sectionInfo)
          ) {
            const { rect } = parsedMeta.value;

            overlays.push({
              png: lassoPng,
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
            });
          } else {
            appendedLassos.push({ note, meta: parsedMeta, png: lassoPng });
          }
        }

        const pages: Array<PdfPageSpec> = [];

        const inlineFullPages: Array<PdfPageSpec> = [];

        const supplementalFullPages: Array<PdfPageSpec> = [];

        for (const note of fullPageNotes) {
          const blobId =
            note.kind === "page" ? note.image_blob_id : (note.page_blob_id ?? note.image_blob_id);

          const fullPng = yield* loadBlobRequired(blobId);
          const fullInfo = pngInfo(fullPng);
          const parsedMeta = decodePromptMeta(note.meta_json);

          const aligned =
            Option.isSome(fullInfo) &&
            isFullPageAlignedToSection(parsedMeta, fullInfo.value, sectionInfo);

          const containsBase = aligned
            ? yield* Effect.tryPromise({
                try: () => pngContainsBaseContent(base.png, fullPng),
                catch: (cause) =>
                  new AppError({
                    status: 500,
                    code: "internal",
                    message: "Unable to verify captured page content",
                    cause,
                  }),
              }).pipe(Effect.orElseSucceed(() => false))
            : false;

          if (containsBase) {
            inlineFullPages.push({
              kind: "image",
              png: fullPng,
              textRuns: base.textRuns,
            });
          } else {
            supplementalFullPages.push({
              kind: "captioned",
              png: fullPng,
              heading: `Page note on ${section.title || section.id}`,
              lines: captionLinesForNote(note, parsedMeta, revision, `section ${section.id}`),
            });
          }
        }

        if (overlays.length > 0 || inlineFullPages.length === 0) {
          pages.push({
            kind: "image",
            png: base.png,
            textRuns: base.textRuns,
            overlays,
          });
        }

        for (const page of inlineFullPages) pages.push(page);

        for (const page of supplementalFullPages) pages.push(page);

        for (const appended of appendedLassos) {
          pages.push({
            kind: "captioned",
            png: appended.png,
            heading: `Lasso note on ${section.title || section.id}`,
            lines: captionLinesForNote(
              appended.note,
              appended.meta,
              revision,
              `section ${section.id}`,
            ),
          });
        }

        return pages;
      });

    const unsectionedNotePages = (
      revision: number,
      notes: ReadonlyArray<ExportPromptRow>,
    ): Effect.Effect<ReadonlyArray<PdfPageSpec>, AppError> =>
      Effect.forEach(
        notes,
        (note) =>
          Effect.gen(function* () {
            if (note.kind === "page" || note.page_blob_id !== null) {
              const blobId =
                note.kind === "page"
                  ? note.image_blob_id
                  : (note.page_blob_id ?? note.image_blob_id);

              const png = yield* loadBlobRequired(blobId);

              return { kind: "image", png } satisfies PdfPageSpec;
            }

            const png = yield* loadBlobRequired(note.image_blob_id);
            const parsedMeta = decodePromptMeta(note.meta_json);

            return {
              kind: "captioned",
              png,
              heading: `Document note (rev ${revision})`,
              lines: captionLinesForNote(note, parsedMeta, revision, "document"),
            } satisfies PdfPageSpec;
          }),
        { concurrency: 1 },
      );

    const pdfStream = Effect.fn("DocumentExporter.pdfStream")(function* (
      documentId: string,
      revision: number,
      variant: PdfVariant,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const { doc, source } = yield* attempt(() => store.requireRevision(documentId, revision));

      const notes =
        variant === "annotated" ? yield* attempt(() => revisionPrompts(db, doc.id, revision)) : [];

      const sectionStream = Stream.fromIterable(source.sections).pipe(
        Stream.mapEffect(
          (section) =>
            variant === "clean"
              ? sectionPngAndText({
                  documentId: doc.id,
                  revision,
                  docTitle: source.title,
                  typeface: typefaceOf(source),
                  sessionId: doc.session_id,
                  section,
                }).pipe(
                  Effect.map(({ png, textRuns }): ReadonlyArray<PdfPageSpec> => [
                    { kind: "image", png, textRuns },
                  ]),
                )
              : sectionAnnotatedPages({
                  documentId: doc.id,
                  revision,
                  docTitle: source.title,
                  typeface: typefaceOf(source),
                  sessionId: doc.session_id,
                  section,
                  notes: Arr.filter(notes, (note) => note.section_id === section.id),
                }),
          { concurrency: 1 },
        ),
        Stream.flatMap(Stream.fromIterable),
      );

      const extraNotes =
        variant === "annotated" ? Arr.filter(notes, (note) => note.section_id === null) : [];

      const extraStream =
        extraNotes.length === 0
          ? Stream.empty
          : Stream.fromEffect(unsectionedNotePages(revision, extraNotes)).pipe(
              Stream.flatMap(Stream.fromIterable),
            );

      const pageReadable = yield* Stream.toReadableStreamEffect(
        Stream.concat(sectionStream, extraStream),
      );

      const title = variant === "annotated" ? `${source.title} (annotated)` : source.title;

      const subject =
        variant === "annotated" ? `Revision ${revision} (annotated)` : `Revision ${revision}`;

      return streamPdf(
        {
          title,
          subject,
          keywords: `documentId=${doc.id}, revision=${revision}, variant=${variant}`,
          createdAtMs: now,
        },
        pageReadable,
      );
    });

    const archiveStream = Effect.fn("DocumentExporter.archiveStream")(function* (
      documentId: string,
      onlyRevision?: number,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const detail = yield* attempt(() => store.documentDetail(documentId));

      const revisionRows = yield* attempt(() =>
        onlyRevision !== undefined
          ? db.all<StoredRevisionRow>(
              "SELECT * FROM revisions WHERE document_id = ? AND revision = ?",
              documentId,
              onlyRevision,
            )
          : db.all<StoredRevisionRow>(
              "SELECT * FROM revisions WHERE document_id = ? ORDER BY revision",
              documentId,
            ),
      );

      if (revisionRows.length === 0) return yield* attempt(() => notFound("Revision"));

      const revNumbers = Arr.map(revisionRows, (row) => row.revision);

      const notes = yield* attempt(() =>
        documentPrompts(db, documentId, onlyRevision !== undefined ? revNumbers : []),
      );

      const docJson = yield* jsonText({ ...detail, exportedRevisions: revNumbers });
      const docJsonBytes = utf8Bytes(docJson);

      const headerStream = Stream.succeed<ZipWriteEntry>({
        path: "document.json",
        bytes: docJsonBytes,
        compress: true,
      });

      const revisionsStream = Stream.fromIterable(revisionRows).pipe(
        Stream.flatMap((row) => {
          const { source } = store.requireRevision(documentId, row.revision);
          const prefix = `revisions/r${row.revision}`;

          const sourceEntry = Stream.fromEffect(
            Effect.gen(function* () {
              const resolves = yield* Schema.decodeEffect(StringArrayFromJson)(
                row.resolves_json,
              ).pipe(
                Effect.mapError(
                  (cause) =>
                    new AppError({
                      status: 500,
                      code: "internal",
                      message: "Invalid resolves_json",
                      cause,
                    }),
                ),
              );

              const text = yield* jsonText({
                documentId: row.document_id,
                revision: row.revision,
                baseRevision: row.base_revision,
                merged: row.merged === 1,
                note: row.note,
                resolves,
                createdAt: isoMs(row.created_at),
                source,
              });

              return {
                path: `${prefix}/source.json`,
                bytes: utf8Bytes(text),
                compress: true,
              } satisfies ZipWriteEntry;
            }),
          );

          const sectionEntries = Stream.fromIterable(source.sections).pipe(
            Stream.mapEffect(
              (section) =>
                sectionPngAndText({
                  documentId,
                  revision: row.revision,
                  docTitle: source.title,
                  typeface: typefaceOf(source),
                  sessionId: detail.sessionId,
                  section,
                }).pipe(
                  Effect.map(({ png }): ZipWriteEntry => ({
                    path: `${prefix}/sections/${section.id}.png`,
                    bytes: png,
                    compress: false,
                  })),
                ),
              { concurrency: 1 },
            ),
          );

          const pdfEntries = Stream.fromIterable<PdfVariant>(["clean", "annotated"]).pipe(
            Stream.mapEffect(
              (variant) =>
                pdfStream(documentId, row.revision, variant).pipe(
                  Effect.map((stream): ZipWriteEntry => ({
                    path: `${prefix}/${variant}.pdf`,
                    stream,
                    compress: false,
                  })),
                ),
              { concurrency: 1 },
            ),
          );

          return Stream.concat(Stream.concat(sourceEntry, sectionEntries), pdfEntries);
        }),
      );

      const notesStream = Stream.fromIterable(notes).pipe(
        Stream.flatMap((note) => {
          const prefix = `notes/${note.id}`;

          const metaEntry = Stream.fromEffect(
            Effect.gen(function* () {
              const meta = yield* parseJson(note.meta_json);

              const text = yield* jsonText({
                id: note.id,
                deviceId: note.device_id,
                clientId: note.client_id,
                sessionId: note.session_id,
                kind: note.kind,
                documentId: note.document_id,
                revision: note.revision,
                sectionId: note.section_id,
                status: note.status,
                resolvedRevision: note.resolved_revision,
                deviceCreatedAt: note.device_created_at,
                createdAt: isoMs(note.created_at),
                seenAt: isoOptionalMs(note.seen_at),
                resolvedAt: isoOptionalMs(note.resolved_at),
                hasPageImage: note.page_blob_id !== null,
                hasInk: note.ink_json !== null,
                meta,
              });

              return {
                path: `${prefix}/meta.json`,
                bytes: utf8Bytes(text),
                compress: true,
              } satisfies ZipWriteEntry;
            }),
          );

          const imageEntry = Stream.fromEffect(
            loadBlobRequired(note.image_blob_id).pipe(
              Effect.map((bytes): ZipWriteEntry => ({
                path: `${prefix}/image.png`,
                bytes,
                compress: false,
              })),
            ),
          );

          const pageEntry =
            note.page_blob_id === null
              ? Stream.empty
              : Stream.fromEffect(
                  loadBlobRequired(note.page_blob_id).pipe(
                    Effect.map((bytes): ZipWriteEntry => ({
                      path: `${prefix}/page.png`,
                      bytes,
                      compress: false,
                    })),
                  ),
                );

          // Keep original ink JSON byte for byte — never parse/re-stringify.
          const inkEntry =
            note.ink_json === null
              ? Stream.empty
              : Stream.succeed<ZipWriteEntry>({
                  path: `${prefix}/ink.json`,
                  bytes: utf8Bytes(note.ink_json),
                  compress: true,
                });

          return Stream.concat(
            Stream.concat(metaEntry, imageEntry),
            Stream.concat(pageEntry, inkEntry),
          );
        }),
      );

      const entryReadable = yield* Stream.toReadableStreamEffect(
        Stream.concat(Stream.concat(headerStream, revisionsStream), notesStream),
      );

      const exportedAt = isoMs(now);

      return streamZip(entryReadable, {
        trailingEntry: (written: ReadonlyArray<ZipWrittenEntry>) => ({
          path: "manifest.json",
          bytes: utf8Bytes(
            canonicalJson({
              format: "manual-document-archive",
              version: 1,
              exportedAt,
              documentId,
              title: detail.title,
              revisions: [...revNumbers],
              entries: Arr.map(written, (entry) => ({
                path: entry.path,
                sha256: entry.sha256,
                bytes: entry.bytes,
              })),
            }),
          ),
          compress: true,
        }),
      });
    });

    const blobSizeBytes = (blobId: string): number =>
      Option.getOrElse(
        blobs.storedSize(blobId),
        () =>
          db.get<{ size: number }>("SELECT length(bytes) AS size FROM blobs WHERE id = ?", blobId)
            ?.size ?? 0,
      );

    const describe = Effect.fn("DocumentExporter.describe")(function* (
      documentId: string,
      revision?: number,
    ) {
      const detail = yield* attempt(() => store.documentDetail(documentId));
      const targetRev = revision ?? detail.latestRevision;
      const { source } = yield* attempt(() => store.requireRevision(documentId, targetRev));

      const revisionRows = yield* attempt(() =>
        revision !== undefined
          ? db.all<StoredRevisionRow>(
              "SELECT * FROM revisions WHERE document_id = ? AND revision = ?",
              documentId,
              revision,
            )
          : db.all<StoredRevisionRow>(
              "SELECT * FROM revisions WHERE document_id = ? ORDER BY revision",
              documentId,
            ),
      );

      const revNumbers = Arr.map(revisionRows, (row) => row.revision);
      const revNotes = yield* attempt(() => revisionPrompts(db, documentId, targetRev));

      const archiveNotes = yield* attempt(() =>
        documentPrompts(db, documentId, revision !== undefined ? revNumbers : []),
      );

      const renderBytes = (rev: number, sections: ReadonlyArray<Section>) =>
        Arr.reduce(sections, 0, (sum, section) => {
          const render = store.getRender(documentId, rev, section.id);

          return render === undefined ? sum : sum + blobSizeBytes(render.id);
        });

      const noteBytes = (rows: ReadonlyArray<ExportPromptRow>) =>
        Arr.reduce(rows, 0, (sum, row) => {
          const img = blobSizeBytes(row.image_blob_id);
          const page = row.page_blob_id === null ? 0 : blobSizeBytes(row.page_blob_id);
          const ink = row.ink_json === null ? 0 : utf8Bytes(row.ink_json).byteLength;

          return sum + img + page + ink;
        });

      const allRenderBytes = Arr.reduce(revisionRows, 0, (sum, row) => {
        const { source: revSource } = store.requireRevision(documentId, row.revision);

        return sum + renderBytes(row.revision, revSource.sections);
      });

      const slug = safeFileSlug(source.title);

      return {
        documentId,
        title: source.title,
        revision: targetRev,
        latestRevision: detail.latestRevision,
        revisions: revNumbers,
        sectionCount: source.sections.length,
        noteCountForRevision: revNotes.length,
        totalNoteCount: archiveNotes.length,
        cleanFilename: `${slug}-r${targetRev}-clean.pdf`,
        annotatedFilename: `${slug}-r${targetRev}-annotated.pdf`,
        archiveFilename:
          revision !== undefined ? `${slug}-r${revision}-archive.zip` : `${slug}-archive.zip`,
        cachedCleanBytes: renderBytes(targetRev, source.sections),
        cachedAnnotatedBytes: renderBytes(targetRev, source.sections) + noteBytes(revNotes),
        cachedArchiveBytes: allRenderBytes + noteBytes(archiveNotes),
      } satisfies DocumentExportSummary;
    });

    return { describe, pdfStream, archiveStream };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
