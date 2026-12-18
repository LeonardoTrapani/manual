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
import { Database, first, type SpaceSql, type SqlNull } from "../core/sql.ts";
import { parseBody, typefaceOf, type Section, type Typeface } from "../core/document.ts";
import { AppError, attempt, notFound } from "../core/errors.ts";
import { canonicalJson } from "../core/ids.ts";
import { jsonText, parseJson } from "../core/json.ts";
import { Repository } from "../core/store.ts";
import { pngInfo, type PngInfo } from "../render/png.ts";
import { Rasterizer } from "../render/rasterizer.ts";
import { utf8Bytes } from "./bytes.ts";
import { streamPdf, type PdfOverlay, type PdfPageSpec } from "./pdf.ts";
import { pngContainsBaseContent } from "./pngCodec.ts";
import { streamZip, type ZipWriteEntry, type ZipWrittenEntry } from "./zip.ts";

type ExportPromptRow = {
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
};

type PdfPromptRow = {
  readonly id: string;
  readonly kind: "page" | "lasso";
  readonly section_id: string | SqlNull;
  readonly meta_json: string;
  readonly image_blob_id: string;
  readonly page_blob_id: string | SqlNull;
  readonly status: string;
  readonly created_at: number;
};

type PromptSizeRow = {
  readonly image_blob_id: string;
  readonly page_blob_id: string | SqlNull;
  readonly ink_bytes: number;
};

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
  note: Pick<PdfPromptRow, "id" | "kind" | "status" | "created_at">,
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

const revisionPrompts = (db: SpaceSql, documentId: string, revision: number) =>
  db.sql
    .exec<PdfPromptRow>(
      `SELECT id, kind, section_id, meta_json, image_blob_id, page_blob_id, status, created_at
       FROM prompts WHERE document_id = ? AND revision = ? ORDER BY created_at, rowid`,
      documentId,
      revision,
    )
    .toArray();

const revisionNumbersOf = (db: SpaceSql, documentId: string, onlyRevision?: number) =>
  Arr.map(
    onlyRevision !== undefined
      ? db.sql
          .exec<{ readonly revision: number }>(
            "SELECT revision FROM revisions WHERE document_id = ? AND revision = ?",
            documentId,
            onlyRevision,
          )
          .toArray()
      : db.sql
          .exec<{ readonly revision: number }>(
            "SELECT revision FROM revisions WHERE document_id = ? ORDER BY revision",
            documentId,
          )
          .toArray(),
    (row) => row.revision,
  );

const documentPromptIds = (db: SpaceSql, documentId: string, onlyRevision?: number) =>
  Arr.map(
    onlyRevision !== undefined
      ? db.sql
          .exec<{ readonly id: string }>(
            "SELECT id FROM prompts WHERE document_id = ? AND (revision IS NULL OR revision = ?) ORDER BY created_at, rowid",
            documentId,
            onlyRevision,
          )
          .toArray()
      : db.sql
          .exec<{ readonly id: string }>(
            "SELECT id FROM prompts WHERE document_id = ? ORDER BY created_at, rowid",
            documentId,
          )
          .toArray(),
    (row) => row.id,
  );

const revisionPromptSizes = (db: SpaceSql, documentId: string, revision: number) =>
  db.sql
    .exec<PromptSizeRow>(
      `SELECT image_blob_id, page_blob_id,
            CASE WHEN ink_json IS NULL THEN 0 ELSE length(CAST(ink_json AS BLOB)) END AS ink_bytes
       FROM prompts WHERE document_id = ? AND revision = ?`,
      documentId,
      revision,
    )
    .toArray();

const documentPromptSizes = (db: SpaceSql, documentId: string, onlyRevision?: number) =>
  onlyRevision !== undefined
    ? db.sql
        .exec<PromptSizeRow>(
          `SELECT image_blob_id, page_blob_id,
                CASE WHEN ink_json IS NULL THEN 0 ELSE length(CAST(ink_json AS BLOB)) END AS ink_bytes
           FROM prompts WHERE document_id = ? AND (revision IS NULL OR revision = ?)`,
          documentId,
          onlyRevision,
        )
        .toArray()
    : db.sql
        .exec<PromptSizeRow>(
          `SELECT image_blob_id, page_blob_id,
                CASE WHEN ink_json IS NULL THEN 0 ELSE length(CAST(ink_json AS BLOB)) END AS ink_bytes
           FROM prompts WHERE document_id = ?`,
          documentId,
        )
        .toArray();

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

        const layout = rasterizer.sectionLayout({
          docTitle,
          documentId,
          revision,
          typeface,
          section,
          annotationImage: lookupImage,
        });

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

    const blobDimensions = (blobId: string): Option.Option<PngInfo> => {
      const row = first(
        db.sql.exec<{ readonly width: number | SqlNull; readonly height: number | SqlNull }>(
          "SELECT width, height FROM blobs WHERE id = ?",
          blobId,
        ),
      );

      if (row === undefined || row.width === null || row.height === null) return Option.none();

      return Option.some({ width: row.width, height: row.height });
    };

    const sectionAnnotatedPagesStream = (params: {
      readonly documentId: string;
      readonly revision: number;
      readonly docTitle: string;
      readonly typeface: Typeface;
      readonly sessionId: string;
      readonly section: Section;
      readonly notes: ReadonlyArray<PdfPromptRow>;
    }): Stream.Stream<PdfPageSpec, AppError> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const { notes, revision, section } = params;
          const base = yield* sectionPngAndText(params);

          if (notes.length === 0) {
            return Stream.succeed<PdfPageSpec>({
              kind: "image",
              png: base.png,
              textRuns: base.textRuns,
            });
          }

          const sectionInfo = Option.getOrElse(pngInfo(base.png), () => ({
            width: 1404,
            height: 1872,
          }));

          interface FullPageCandidate {
            readonly note: PdfPromptRow;
            readonly blobId: string;
            readonly meta: Option.Option<ParsedPromptMeta>;
            readonly aligned: boolean | "unknown";
          }

          const fullCandidates: Array<FullPageCandidate> = [];
          const overlays: Array<PdfOverlay> = [];

          const appendedLassos: Array<{
            readonly note: PdfPromptRow;
            readonly meta: Option.Option<ParsedPromptMeta>;
          }> = [];

          for (const note of notes) {
            const parsedMeta = decodePromptMeta(note.meta_json);

            if (note.kind === "page" || note.page_blob_id !== null) {
              const blobId =
                note.kind === "page"
                  ? note.image_blob_id
                  : (note.page_blob_id ?? note.image_blob_id);

              const dims = yield* attempt(() => blobDimensions(blobId));

              const aligned: boolean | "unknown" = Option.match(dims, {
                onNone: () => "unknown",
                onSome: (info) => isFullPageAlignedToSection(parsedMeta, info, sectionInfo),
              });

              fullCandidates.push({ note, blobId, meta: parsedMeta, aligned });
              continue;
            }

            if (Option.isSome(parsedMeta) && parsedMeta.value.rect !== null) {
              const dims = yield* attempt(() => blobDimensions(note.image_blob_id));

              if (Option.isSome(dims)) {
                if (canOverlayLasso(parsedMeta.value, dims.value, sectionInfo)) {
                  const lassoPng = yield* loadBlobRequired(note.image_blob_id);
                  const { rect } = parsedMeta.value;

                  overlays.push({
                    png: lassoPng,
                    x: rect.x,
                    y: rect.y,
                    width: rect.width,
                    height: rect.height,
                  });
                } else {
                  appendedLassos.push({ note, meta: parsedMeta });
                }
              } else {
                const lassoPng = yield* loadBlobRequired(note.image_blob_id);
                const lassoInfo = pngInfo(lassoPng);

                if (
                  Option.isSome(lassoInfo) &&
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
                  appendedLassos.push({ note, meta: parsedMeta });
                }
              }
            } else {
              appendedLassos.push({ note, meta: parsedMeta });
            }
          }

          const checkContainsBase = (basePng: Uint8Array, candidate: FullPageCandidate) =>
            Effect.gen(function* () {
              const fullPng = yield* loadBlobRequired(candidate.blobId);

              const aligned =
                candidate.aligned === "unknown"
                  ? Option.exists(pngInfo(fullPng), (info) =>
                      isFullPageAlignedToSection(candidate.meta, info, sectionInfo),
                    )
                  : candidate.aligned;

              if (!aligned) return Option.none<Uint8Array>();

              const contains = yield* Effect.tryPromise({
                try: () => pngContainsBaseContent(basePng, fullPng),
                catch: (cause) =>
                  new AppError({
                    status: 500,
                    code: "internal",
                    message: "Unable to verify captured page content",
                    cause,
                  }),
              }).pipe(Effect.orElseSucceed(() => false));

              return contains ? Option.some(fullPng) : Option.none<Uint8Array>();
            });

          const hasPossiblyAligned = Arr.some(fullCandidates, (c) => c.aligned !== false);

          const initialSupplemental = new Set<number>(
            Arr.filterMap(
              Arr.map(fullCandidates, (candidate, index) => [index, candidate] as const),
              ([index, candidate]) =>
                candidate.aligned === false ? Result.succeed(index) : Result.failVoid,
            ),
          );

          interface PageStreamState {
            readonly phase: "first" | "inline" | "supplemental" | "lassos" | "done";
            readonly basePng: Option.Option<Uint8Array>;
            readonly overlays: ReadonlyArray<PdfOverlay>;
            readonly scanIndex: number;
            readonly suppIndex: number;
            readonly lassoIndex: number;
            readonly supplemental: ReadonlySet<number>;
          }

          const scanInline = (
            basePng: Uint8Array,
            startIndex: number,
            supplemental: ReadonlySet<number>,
          ): Effect.Effect<
            {
              readonly page: Option.Option<PdfPageSpec>;
              readonly nextIndex: number;
              readonly supplemental: ReadonlySet<number>;
            },
            AppError
          > =>
            Effect.gen(function* () {
              const nextSupplemental = new Set(supplemental);

              const indices =
                startIndex < fullCandidates.length
                  ? Arr.range(startIndex, fullCandidates.length - 1)
                  : [];

              for (const idx of indices) {
                const candidate = fullCandidates[idx];

                if (candidate === undefined || candidate.aligned === false) continue;

                const matched = yield* checkContainsBase(basePng, candidate);

                if (Option.isSome(matched)) {
                  return {
                    page: Option.some<PdfPageSpec>({
                      kind: "image",
                      png: matched.value,
                      textRuns: base.textRuns,
                    }),
                    nextIndex: idx + 1,
                    supplemental: nextSupplemental,
                  };
                }

                nextSupplemental.add(idx);
              }

              return {
                page: Option.none(),
                nextIndex: fullCandidates.length,
                supplemental: nextSupplemental,
              };
            });

          const step = (
            state: PageStreamState,
          ): Effect.Effect<
            readonly [ReadonlyArray<PdfPageSpec>, Option.Option<PageStreamState>],
            AppError
          > =>
            Effect.gen(function* () {
              if (state.phase === "first") {
                if (state.overlays.length > 0 || !hasPossiblyAligned) {
                  if (Option.isSome(state.basePng)) {
                    return [
                      [
                        {
                          kind: "image",
                          png: state.basePng.value,
                          textRuns: base.textRuns,
                          overlays: state.overlays,
                        },
                      ],
                      Option.some({
                        ...state,
                        phase: hasPossiblyAligned ? "inline" : "supplemental",
                        basePng: hasPossiblyAligned ? state.basePng : Option.none(),
                        overlays: [],
                      }),
                    ] as const;
                  }
                } else if (Option.isSome(state.basePng)) {
                  const found = yield* scanInline(
                    state.basePng.value,
                    state.scanIndex,
                    state.supplemental,
                  );

                  if (Option.isSome(found.page)) {
                    return [
                      [found.page.value],
                      Option.some({
                        ...state,
                        phase: "inline",
                        overlays: [],
                        scanIndex: found.nextIndex,
                        supplemental: found.supplemental,
                      }),
                    ] as const;
                  }

                  return [
                    [
                      {
                        kind: "image",
                        png: state.basePng.value,
                        textRuns: base.textRuns,
                        overlays: [],
                      },
                    ],
                    Option.some({
                      ...state,
                      phase: "supplemental",
                      basePng: Option.none(),
                      overlays: [],
                      scanIndex: found.nextIndex,
                      supplemental: found.supplemental,
                    }),
                  ] as const;
                }
              }

              if (state.phase === "inline") {
                if (Option.isSome(state.basePng)) {
                  const found = yield* scanInline(
                    state.basePng.value,
                    state.scanIndex,
                    state.supplemental,
                  );

                  if (Option.isSome(found.page)) {
                    return [
                      [found.page.value],
                      Option.some({
                        ...state,
                        scanIndex: found.nextIndex,
                        supplemental: found.supplemental,
                      }),
                    ] as const;
                  }

                  return yield* step({
                    ...state,
                    phase: "supplemental",
                    basePng: Option.none(),
                    scanIndex: found.nextIndex,
                    supplemental: found.supplemental,
                  });
                }

                return yield* step({ ...state, phase: "supplemental" });
              }

              if (state.phase === "supplemental") {
                const indices =
                  state.suppIndex < fullCandidates.length
                    ? Arr.range(state.suppIndex, fullCandidates.length - 1)
                    : [];

                for (const idx of indices) {
                  if (!state.supplemental.has(idx)) continue;

                  const entry = fullCandidates[idx];

                  if (entry === undefined) continue;

                  const fullPng = yield* loadBlobRequired(entry.blobId);

                  return [
                    [
                      {
                        kind: "captioned",
                        png: fullPng,
                        heading: `Page note on ${section.title || section.id}`,
                        lines: captionLinesForNote(
                          entry.note,
                          entry.meta,
                          revision,
                          `section ${section.id}`,
                        ),
                      },
                    ],
                    Option.some({ ...state, suppIndex: idx + 1 }),
                  ] as const;
                }

                return yield* step({ ...state, phase: "lassos", suppIndex: fullCandidates.length });
              }

              if (state.phase === "lassos") {
                const entry = appendedLassos[state.lassoIndex];

                if (entry !== undefined) {
                  const lassoPng = yield* loadBlobRequired(entry.note.image_blob_id);

                  return [
                    [
                      {
                        kind: "captioned",
                        png: lassoPng,
                        heading: `Lasso note on ${section.title || section.id}`,
                        lines: captionLinesForNote(
                          entry.note,
                          entry.meta,
                          revision,
                          `section ${section.id}`,
                        ),
                      },
                    ],
                    Option.some({ ...state, lassoIndex: state.lassoIndex + 1 }),
                  ] as const;
                }
              }

              return [[], Option.none()] as const;
            });

          return Stream.paginate<PageStreamState, PdfPageSpec, AppError>(
            {
              phase: "first",
              basePng: Option.some(base.png),
              overlays,
              scanIndex: 0,
              suppIndex: 0,
              lassoIndex: 0,
              supplemental: initialSupplemental,
            },
            step,
          );
        }),
      );

    const unsectionedNotePage = (
      revision: number,
      note: PdfPromptRow,
    ): Effect.Effect<PdfPageSpec, AppError> =>
      Effect.gen(function* () {
        if (note.kind === "page" || note.page_blob_id !== null) {
          const blobId =
            note.kind === "page" ? note.image_blob_id : (note.page_blob_id ?? note.image_blob_id);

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
      });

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
        Stream.flatMap((section) =>
          variant === "clean"
            ? Stream.fromEffect(
                sectionPngAndText({
                  documentId: doc.id,
                  revision,
                  docTitle: source.title,
                  typeface: typefaceOf(source),
                  sessionId: doc.session_id,
                  section,
                }).pipe(
                  Effect.map(({ png, textRuns }): PdfPageSpec => ({
                    kind: "image",
                    png,
                    textRuns,
                  })),
                ),
              )
            : sectionAnnotatedPagesStream({
                documentId: doc.id,
                revision,
                docTitle: source.title,
                typeface: typefaceOf(source),
                sessionId: doc.session_id,
                section,
                notes: Arr.filter(notes, (note) => note.section_id === section.id),
              }),
        ),
      );

      const extraNotes =
        variant === "annotated" ? Arr.filter(notes, (note) => note.section_id === null) : [];

      const extraStream =
        extraNotes.length === 0
          ? Stream.empty
          : Stream.fromIterable(extraNotes).pipe(
              Stream.mapEffect((note) => unsectionedNotePage(revision, note), { concurrency: 1 }),
            );

      const pageReadable = yield* Stream.toReadableStreamEffect(
        Stream.concat(sectionStream, extraStream),
        { strategy: { highWaterMark: 0 } },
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
      const revNumbers = yield* attempt(() => revisionNumbersOf(db, documentId, onlyRevision));

      if (revNumbers.length === 0) return yield* attempt(() => notFound("Revision"));

      const noteIds = yield* attempt(() => documentPromptIds(db, documentId, onlyRevision));
      const docJson = yield* jsonText({ ...detail, exportedRevisions: revNumbers });
      const docJsonBytes = utf8Bytes(docJson);

      const headerStream = Stream.succeed<ZipWriteEntry>({
        path: "document.json",
        bytes: docJsonBytes,
        compress: true,
      });

      const revisionsStream = Stream.fromIterable(revNumbers).pipe(
        Stream.flatMap((revision) => {
          const prefix = `revisions/r${revision}`;

          const sourceAndSections = Stream.unwrap(
            Effect.gen(function* () {
              const { row, source } = yield* attempt(() =>
                store.requireRevision(documentId, revision),
              );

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
                      revision,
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

              return Stream.concat(sourceEntry, sectionEntries);
            }),
          );

          const pdfEntries = Stream.fromIterable<PdfVariant>(["clean", "annotated"]).pipe(
            Stream.mapEffect(
              (variant) =>
                pdfStream(documentId, revision, variant).pipe(
                  Effect.map((stream): ZipWriteEntry => ({
                    path: `${prefix}/${variant}.pdf`,
                    stream,
                    compress: false,
                  })),
                ),
              { concurrency: 1 },
            ),
          );

          return Stream.concat(sourceAndSections, pdfEntries);
        }),
      );

      const notesStream = Stream.fromIterable(noteIds).pipe(
        Stream.flatMap((noteId) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const note = yield* attempt(() =>
                Option.fromUndefinedOr(
                  first(db.sql.exec<ExportPromptRow>("SELECT * FROM prompts WHERE id = ?", noteId)),
                ),
              );

              if (Option.isNone(note)) return Stream.empty;

              const row = note.value;
              const prefix = `notes/${row.id}`;

              const metaEntry = Stream.fromEffect(
                Effect.gen(function* () {
                  const meta = yield* parseJson(row.meta_json);

                  const text = yield* jsonText({
                    id: row.id,
                    deviceId: row.device_id,
                    clientId: row.client_id,
                    sessionId: row.session_id,
                    kind: row.kind,
                    documentId: row.document_id,
                    revision: row.revision,
                    sectionId: row.section_id,
                    status: row.status,
                    resolvedRevision: row.resolved_revision,
                    deviceCreatedAt: row.device_created_at,
                    createdAt: isoMs(row.created_at),
                    seenAt: isoOptionalMs(row.seen_at),
                    resolvedAt: isoOptionalMs(row.resolved_at),
                    hasPageImage: row.page_blob_id !== null,
                    hasInk: row.ink_json !== null,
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
                loadBlobRequired(row.image_blob_id).pipe(
                  Effect.map((bytes): ZipWriteEntry => ({
                    path: `${prefix}/image.png`,
                    bytes,
                    compress: false,
                  })),
                ),
              );

              const pageEntry =
                row.page_blob_id === null
                  ? Stream.empty
                  : Stream.fromEffect(
                      loadBlobRequired(row.page_blob_id).pipe(
                        Effect.map((bytes): ZipWriteEntry => ({
                          path: `${prefix}/page.png`,
                          bytes,
                          compress: false,
                        })),
                      ),
                    );

              // Keep original ink JSON byte for byte — never parse/re-stringify.
              const inkEntry =
                row.ink_json === null
                  ? Stream.empty
                  : Stream.succeed<ZipWriteEntry>({
                      path: `${prefix}/ink.json`,
                      bytes: utf8Bytes(row.ink_json),
                      compress: true,
                    });

              return Stream.concat(
                Stream.concat(metaEntry, imageEntry),
                Stream.concat(pageEntry, inkEntry),
              );
            }),
          ),
        ),
      );

      const entryReadable = yield* Stream.toReadableStreamEffect(
        Stream.concat(Stream.concat(headerStream, revisionsStream), notesStream),
        { strategy: { highWaterMark: 0 } },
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
          first(
            db.sql.exec<{ size: number }>(
              "SELECT length(bytes) AS size FROM blobs WHERE id = ?",
              blobId,
            ),
          )?.size ?? 0,
      );

    const describe = Effect.fn("DocumentExporter.describe")(function* (
      documentId: string,
      revision?: number,
    ) {
      const detail = yield* attempt(() => store.documentDetail(documentId));
      const targetRev = revision ?? detail.latestRevision;
      const { source } = yield* attempt(() => store.requireRevision(documentId, targetRev));
      const revNumbers = yield* attempt(() => revisionNumbersOf(db, documentId, revision));
      const revNotes = yield* attempt(() => revisionPromptSizes(db, documentId, targetRev));
      const archiveNotes = yield* attempt(() => documentPromptSizes(db, documentId, revision));

      const renderBytes = (rev: number, sections: ReadonlyArray<Section>) =>
        Arr.reduce(sections, 0, (sum, section) => {
          const render = store.getRender(documentId, rev, section.id);

          return render === undefined ? sum : sum + blobSizeBytes(render.id);
        });

      const noteBytes = (rows: ReadonlyArray<PromptSizeRow>) =>
        Arr.reduce(rows, 0, (sum, row) => {
          const img = blobSizeBytes(row.image_blob_id);
          const page = row.page_blob_id === null ? 0 : blobSizeBytes(row.page_blob_id);

          return sum + img + page + row.ink_bytes;
        });

      const allRenderBytes = Arr.reduce(revNumbers, 0, (sum, rev) => {
        const { source: revSource } = store.requireRevision(documentId, rev);

        return sum + renderBytes(rev, revSource.sections);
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
