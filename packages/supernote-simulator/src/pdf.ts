/**
 * Real PDF inspection and rasterization for the Supernote simulator, backed by Mozilla pdfjs-dist.
 * Page counts and sizes come from the PDF's bytes, and pages are drawn from the PDF's content.
 * pdf.js skips content it cannot read and only logs a warning, which would leave a blank or black
 * area that looks like a real page, so every such warning is a failure here.
 */

import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Effect, Predicate, Schema, Semaphore } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";

import { scaleRgba } from "./png.ts";
import type { PageSize, RgbaImage } from "./types.ts";

const requireFromHere = createRequire(import.meta.url);

/** pdf.js reads this with `fs.readFile`, so it is a path with a trailing slash, not a file: URL. */
const STANDARD_FONTS_DIR = fileURLToPath(
  new URL("standard_fonts/", pathToFileURL(requireFromHere.resolve("pdfjs-dist/package.json"))),
);

/** Computes lowercase hex SHA-256 using WebCrypto (no `node:crypto` dependency). */
export function sha256Hex(bytes: Uint8Array): Effect.Effect<string, PdfError> {
  return Effect.tryPromise({
    try: () => globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(bytes)),
    catch: (cause) => PdfError.make({ message: `SHA-256 failed: ${errorMessage(cause)}` }),
  }).pipe(
    Effect.map((digest) =>
      Arr.join(
        Arr.map(Array.from(new Uint8Array(digest)), (byte) =>
          Str.padStart(2, "0")(byte.toString(16)),
        ),
        "",
      ),
    ),
  );
}

const PDF_MAGIC = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]); // "%PDF-"

export class PdfError extends Schema.TaggedError<PdfError, { readonly brand: unique symbol }>()(
  "PdfError",
  {
    message: Schema.String,
  },
) {}

export interface PdfPageInfo {
  readonly widthPt: number;
  readonly heightPt: number;
}

export interface PdfDocumentInfo {
  readonly pageCount: number;
  readonly pages: ReadonlyArray<PdfPageInfo>;
}

interface CanvasContext2d {
  fillStyle: string;
  fillRect(x: number, y: number, w: number, h: number): void;
  getImageData(
    sx: number,
    sy: number,
    sw: number,
    sh: number,
  ): { readonly data: Uint8ClampedArray };
}

type PdfPageProxy = Awaited<ReturnType<pdfjs.PDFDocumentProxy["getPage"]>>;

type RenderParams = Parameters<PdfPageProxy["render"]>[0];

interface CanvasAndContext {
  readonly canvas: RenderParams["canvas"];
  readonly context: CanvasContext2d & RenderParams["canvasContext"];
}

interface PdfCanvasFactory {
  create(width: number, height: number): CanvasAndContext;
  destroy(canvasAndContext: CanvasAndContext): void;
}

function errorMessage(cause: unknown): string {
  if (Predicate.isError(cause) && cause.message.length > 0) return cause.message;

  return String(cause);
}

/** Returns true when `bytes` begin with the `%PDF-` header magic. */
export function isPdfBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PDF_MAGIC.byteLength) return false;

  for (let i = 0; i < PDF_MAGIC.byteLength; i += 1) {
    if (bytes[i] !== PDF_MAGIC[i]) return false;
  }

  return true;
}

/**
 * Computes device pixel dimensions for a PDF page fitted to `screen` while preserving aspect ratio.
 * A 3:4 page fills the full screen (`1404x1872` on Nomad, `1920x2560` on Manta).
 */
export function fitPdfPageToScreen(widthPt: number, heightPt: number, screen: PageSize): PageSize {
  if (!Number.isFinite(widthPt) || !Number.isFinite(heightPt) || widthPt <= 0 || heightPt <= 0) {
    return { width: screen.width, height: screen.height };
  }

  const scale = Math.min(screen.width / widthPt, screen.height / heightPt);

  return {
    width: Math.max(1, Math.round(widthPt * scale)),
    height: Math.max(1, Math.round(heightPt * scale)),
  };
}

/** True for the pdf.js log lines that mean some content was dropped or replaced. */
function reportsLostContent(line: string): boolean {
  return (
    Str.startsWith("Warning: ")(line) ||
    (Str.startsWith("Info: ")(line) && Str.includes("flate stream")(line))
  );
}

/** pdf.js logs through module-wide state, so one document is read at a time. */
const pdfJsLock = Semaphore.makeUnsafe(1);

/** Runs `use` and fails if pdf.js reported content it could not read, even when `use` succeeded. */
function failOnLostContent<A>(use: Effect.Effect<A, PdfError>): Effect.Effect<A, PdfError> {
  const guarded = Effect.acquireUseRelease(
    Effect.sync(() => {
      const { warn, info } = console;
      const lost: Array<string> = [];

      const capture =
        (forward: typeof warn): typeof warn =>
        (...args) => {
          const line = String(args[0]);

          if (reportsLostContent(line)) lost.push(line);
          else if (!Str.startsWith("Info: ")(line)) forward(...args);
        };

      console.warn = capture(warn);
      console.info = capture(info);

      return { warn, info, lost };
    }),
    ({ lost }) =>
      Effect.filterOrFail(
        use,
        () => lost.length === 0,
        () => PdfError.make({ message: `PDF content cannot be drawn: ${Arr.join(lost, "; ")}` }),
      ),
    ({ warn, info }) =>
      Effect.sync(() => {
        console.warn = warn;
        console.info = info;
      }),
  );

  return pdfJsLock.withPermit(guarded);
}

function openPdfDocument(bytes: Uint8Array) {
  return Effect.gen(function* () {
    if (!isPdfBytes(bytes)) {
      return yield* PdfError.make({ message: "File does not start with a %PDF- header" });
    }

    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      standardFontDataUrl: STANDARD_FONTS_DIR,
      // The bundled fonts draw the same page on every machine.
      useSystemFonts: false,
      // With `stopAtErrors: true` pdf.js resolves the page before it rejects, and the error is lost.
      stopAtErrors: false,
      verbosity: pdfjs.VerbosityLevel.INFOS,
    });

    const doc = yield* Effect.tryPromise({
      try: () => loadingTask.promise,
      catch: (cause) => PdfError.make({ message: `Failed to parse PDF: ${errorMessage(cause)}` }),
    }).pipe(
      Effect.tapError(() =>
        Effect.tryPromise({
          try: () => loadingTask.destroy(),
          catch: () => undefined,
        }).pipe(Effect.ignore),
      ),
    );

    return { loadingTask, doc };
  });
}

function closeLoadingTask(loadingTask: pdfjs.PDFDocumentLoadingTask): Effect.Effect<void> {
  return Effect.tryPromise({
    try: () => loadingTask.destroy(),
    catch: () => undefined,
  }).pipe(Effect.ignore);
}

/** Parses PDF bytes and returns the page count and point dimensions of every page. */
export function inspectPdfBytes(bytes: Uint8Array): Effect.Effect<PdfDocumentInfo, PdfError> {
  const inspect = Effect.acquireUseRelease(
    openPdfDocument(bytes),
    ({ doc }) =>
      Effect.gen(function* () {
        if (doc.numPages <= 0) {
          return yield* PdfError.make({ message: "PDF contains no pages" });
        }

        const pageNumbers = Arr.makeBy(doc.numPages, (index) => index + 1);

        const pages = yield* Effect.forEach(
          pageNumbers,
          (pageNum) =>
            Effect.gen(function* () {
              const page = yield* Effect.tryPromise({
                try: () => doc.getPage(pageNum),
                catch: (cause) =>
                  PdfError.make({
                    message: `Failed to load PDF page ${pageNum - 1}: ${errorMessage(cause)}`,
                  }),
              });

              const viewport = page.getViewport({ scale: 1 });

              if (
                !Number.isFinite(viewport.width) ||
                !Number.isFinite(viewport.height) ||
                viewport.width <= 0 ||
                viewport.height <= 0
              ) {
                return yield* PdfError.make({
                  message: `Invalid PDF page ${pageNum - 1} dimensions: ${viewport.width}x${viewport.height}`,
                });
              }

              return { widthPt: viewport.width, heightPt: viewport.height } satisfies PdfPageInfo;
            }),
          { concurrency: 1 },
        );

        return { pageCount: doc.numPages, pages } satisfies PdfDocumentInfo;
      }),
    ({ loadingTask }) => closeLoadingTask(loadingTask),
  );

  return failOnLostContent(inspect).pipe(Effect.withSpan("Pdf.inspectPdfBytes"));
}

function renderPdfPageOnCanvas(
  doc: pdfjs.PDFDocumentProxy,
  page: PdfPageProxy,
  targetSize: PageSize,
): Effect.Effect<RgbaImage, PdfError> {
  return Effect.gen(function* () {
    const vp1 = page.getViewport({ scale: 1 });

    if (
      !Number.isFinite(vp1.width) ||
      !Number.isFinite(vp1.height) ||
      vp1.width <= 0 ||
      vp1.height <= 0
    ) {
      return yield* PdfError.make({
        message: `Invalid PDF page viewport: ${vp1.width}x${vp1.height}`,
      });
    }

    const scale = Math.max(targetSize.width / vp1.width, targetSize.height / vp1.height);
    const vp = page.getViewport({ scale });
    const renderW = Math.max(1, Math.round(vp.width));
    const renderH = Math.max(1, Math.round(vp.height));

    // SAFETY: pdfjs-dist types `doc.canvasFactory` as `object`, while NodeCanvasFactory exposes create/destroy.
    const canvasFactory = doc.canvasFactory as PdfCanvasFactory;

    const rendered = yield* Effect.acquireUseRelease(
      Effect.try({
        try: () => canvasFactory.create(renderW, renderH),
        catch: (cause) =>
          PdfError.make({
            message: `Failed to allocate PDF render canvas: ${errorMessage(cause)}`,
          }),
      }),
      (canvasAndContext) =>
        Effect.gen(function* () {
          canvasAndContext.context.fillStyle = "#ffffff";
          canvasAndContext.context.fillRect(0, 0, renderW, renderH);

          yield* Effect.tryPromise({
            try: () =>
              page.render({
                canvasContext: canvasAndContext.context,
                viewport: vp,
                canvas: canvasAndContext.canvas,
                background: "rgb(255, 255, 255)",
              }).promise,
            catch: (cause) =>
              PdfError.make({ message: `Failed to render PDF page: ${errorMessage(cause)}` }),
          });

          const imageData = canvasAndContext.context.getImageData(0, 0, renderW, renderH);

          return {
            width: renderW,
            height: renderH,
            data: new Uint8Array(imageData.data),
          } satisfies RgbaImage;
        }),
      (canvasAndContext) =>
        Effect.sync(() => {
          canvasFactory.destroy(canvasAndContext);
        }),
    );

    if (rendered.width === targetSize.width && rendered.height === targetSize.height) {
      return rendered;
    }

    return scaleRgba(rendered, targetSize.width, targetSize.height);
  });
}

/**
 * Renders a 0-based page from real PDF bytes into an RGBA image of exact dimensions `targetSize`.
 * Fails loudly with `PdfError` if the PDF or page content cannot be parsed or drawn.
 */
export function renderPdfPageBytes(
  bytes: Uint8Array,
  pageIndex: number,
  targetSize: PageSize,
): Effect.Effect<RgbaImage, PdfError> {
  return Effect.gen(function* () {
    if (!Number.isInteger(pageIndex) || pageIndex < 0) {
      return yield* PdfError.make({ message: `Invalid PDF page index: ${pageIndex}` });
    }

    if (
      !Number.isInteger(targetSize.width) ||
      !Number.isInteger(targetSize.height) ||
      targetSize.width < 1 ||
      targetSize.height < 1
    ) {
      return yield* PdfError.make({
        message: `Invalid render target size: ${targetSize.width}x${targetSize.height}`,
      });
    }

    const render = Effect.acquireUseRelease(
      openPdfDocument(bytes),
      ({ doc }) =>
        Effect.gen(function* () {
          if (pageIndex >= doc.numPages) {
            return yield* PdfError.make({
              message: `PDF page ${pageIndex} out of range (document has ${doc.numPages} pages)`,
            });
          }

          const page = yield* Effect.tryPromise({
            try: () => doc.getPage(pageIndex + 1),
            catch: (cause) =>
              PdfError.make({
                message: `Failed to load PDF page ${pageIndex}: ${errorMessage(cause)}`,
              }),
          });

          return yield* renderPdfPageOnCanvas(doc, page, targetSize);
        }),
      ({ loadingTask }) => closeLoadingTask(loadingTask),
    );

    return yield* failOnLostContent(render);
  }).pipe(Effect.withSpan("Pdf.renderPdfPageBytes"));
}
