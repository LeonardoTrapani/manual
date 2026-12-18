// Drives PDFium (Chrome's PDF engine, compiled to WebAssembly by @embedpdf/pdfium) to draw pages of
// a PDF: the same code in the renderer Worker and in the tests' Node composition, each of which
// compiles the module and passes it here. No PDF is parsed or drawn by Manual's own code.
//
// Bounds: PDFium's memory may grow to PDF_PAGE_LIMITS.heapBytes and no further (its growth hook is
// wrapped, so an allocation past it fails inside PDFium, which then leaves out what it could not
// hold, or aborts). An instance that grew past REUSE_BYTES, or aborted, is dropped after its job,
// which gives its memory back: WebAssembly memory only shrinks with the instance that owns it. One
// job runs at a time per instance.

import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Option,
  Predicate,
  Result,
  Semaphore,
  Stream,
} from "effect";
import * as Arr from "effect/Array";

import { AppError } from "../core/errors.ts";
import {
  PDF_PAGE_LIMITS,
  type DrawnPdfPage,
  type DrawnPdfPages,
  type PdfPagesJob,
  type UndrawnPdfPage,
} from "./pdfPages.ts";
import { encodePng } from "./pngStream.ts";

/** The functions of @embedpdf/pdfium's wrapped module this file calls. */
interface PdfiumModule {
  readonly pdfium: {
    readonly wasmExports: {
      readonly malloc: (size: number) => number;
      readonly free: (pointer: number) => void;
    };
  };
  readonly PDFiumExt_Init: () => void;
  readonly FPDF_LoadMemDocument: (pointer: number, size: number, password: string) => number;
  readonly FPDF_GetLastError: () => number;
  readonly FPDF_GetPageCount: (doc: number) => number;
  readonly FPDF_LoadPage: (doc: number, index: number) => number;
  readonly FPDF_GetPageWidthF: (page: number) => number;
  readonly FPDF_GetPageHeightF: (page: number) => number;
  readonly FPDF_RenderPageBitmap: (
    bitmap: number,
    page: number,
    left: number,
    top: number,
    width: number,
    height: number,
    rotate: number,
    flags: number,
  ) => void;
  readonly FPDF_ClosePage: (page: number) => void;
  readonly FPDF_CloseDocument: (doc: number) => void;
  readonly FPDFBitmap_Create: (width: number, height: number, alpha: number) => number;
  readonly FPDFBitmap_FillRect: (
    bitmap: number,
    left: number,
    top: number,
    width: number,
    height: number,
    color: number,
  ) => boolean;
  readonly FPDFBitmap_GetBuffer: (bitmap: number) => number;
  readonly FPDFBitmap_GetStride: (bitmap: number) => number;
  readonly FPDFBitmap_Destroy: (bitmap: number) => void;
}

/**
 * What Emscripten gives a module to instantiate: here, only the hook that grows its memory is read
 * (the other imports pass through as they are).
 */
export interface EmscriptenImports {
  readonly env: {
    readonly emscripten_resize_heap: (requested: number) => number;
    /** Emscripten's abort, as PDFium calls it: the module stops, and its start fails. */
    readonly _abort_js?: () => void;
  };
}

/** Emscripten's hook for a module whose WebAssembly is compiled elsewhere. */
interface PdfiumOverrides<Instance, Imports extends EmscriptenImports = EmscriptenImports> {
  readonly instantiateWasm: (
    imports: Imports,
    ready: (instance: Instance) => void,
  ) => Record<never, never>;
}

/** A module's memory, as WebAssembly.Memory is: growing replaces its buffer. */
export interface WasmMemory {
  readonly buffer: ArrayBufferLike;
  readonly grow: (pages: number) => number;
}

/** An instance of the module, and its memory. */
export interface Instantiated<Instance> {
  readonly instance: Instance;
  readonly memory: WasmMemory;
}

/** `init` of @embedpdf/pdfium, for the platform's kind of WebAssembly instance. */
export type PdfiumInit<Instance, Imports extends EmscriptenImports = EmscriptenImports> = (
  overrides: PdfiumOverrides<Instance, Imports>,
) => Promise<PdfiumModule>;

/** The page's own annotations (form fields, comments) as a viewer shows them; bytes as R, G, B, x. */
const FPDF_ANNOT = 0x01;

const FPDF_REVERSE_BYTE_ORDER = 0x10;

const WHITE = 0xffffffff;

const RGBX_BYTES = 4;

const RGB_BYTES = 3;

/** Rows converted to PNG rows at a time: a few hundred kilobytes outside PDFium's memory. */
const BAND_ROWS = 128;

/** An instance whose memory grew past this is dropped after its job: the next one starts small. */
const REUSE_BYTES = 32 * 1024 * 1024;

/** A WebAssembly memory page. */
const PAGE = 65536;

/** How much Emscripten grows the memory past what it asks for (MEMORY_GROWTH_GEOMETRIC_STEP). */
const OVERGROWTH = 1.2;

/** PDFium's FPDF_ERR_PASSWORD and FPDF_ERR_SECURITY. */
const PASSWORD_ERRORS: ReadonlyArray<number> = [4, 5];

interface Engine {
  readonly module: PdfiumModule;
  /** PDFium's memory as it is now: read again after anything that may grow it. */
  readonly heap: () => Uint8Array;
  /** Whether PDFium asked for more memory than the bound since the flag was last cleared. */
  readonly starved: { value: boolean };
}

const unavailable = (cause: unknown) =>
  new AppError({
    status: 503,
    code: "render_unavailable",
    message: "The PDF engine could not be started; try again later",
    cause,
  });

const unreadable = (message: string) =>
  new AppError({ status: 422, code: "pdf_unreadable", message });

const tooLarge = () =>
  new AppError({
    status: 413,
    code: "pdf_too_large_to_read",
    message: `This PDF does not fit in the ${PDF_PAGE_LIMITS.heapBytes / 1024 / 1024} MiB the PDF engine may use: its pages cannot be drawn. Its download (manual_export) is unchanged.`,
  });

/** Copies `rows` rows of the bitmap from `top` as PNG rows: a filter byte (none), then R, G, B. */
const bitmapRows = (
  heap: Uint8Array,
  bitmap: { readonly buffer: number; readonly stride: number; readonly width: number },
  top: number,
  rows: number,
) => {
  const line = RGB_BYTES * bitmap.width + 1;
  const out = new Uint8Array(rows * line);

  Arr.forEach(Arr.range(0, rows - 1), (row) => {
    const source = bitmap.buffer + (top + row) * bitmap.stride;
    const target = row * line;

    out[target] = 0;

    for (let x = 0; x < bitmap.width; x += 1) {
      const from = source + x * RGBX_BYTES;
      const to = target + 1 + x * RGB_BYTES;

      out[to] = heap[from] ?? 255;
      out[to + 1] = heap[from + 1] ?? 255;
      out[to + 2] = heap[from + 2] ?? 255;
    }
  });

  return out;
};

/** The page's size in pixels: its longer side `longSide`, its proportions kept, at least 1 × 1. */
const pixelSize = (
  points: { readonly width: number; readonly height: number },
  longSide: number,
) => {
  const scale = longSide / Math.max(points.width, points.height, Number.EPSILON);

  return {
    width: Math.min(longSide, Math.max(1, Math.round(points.width * scale))),
    height: Math.min(longSide, Math.max(1, Math.round(points.height * scale))),
  };
};

/** Draws one page of an open document as a PNG; none when PDFium could not allocate the bitmap. */
const drawPage = (
  instance: Engine,
  doc: number,
  index: number,
  longSide: number,
): Effect.Effect<DrawnPdfPage | UndrawnPdfPage, AppError> =>
  Effect.gen(function* () {
    const pdfium = instance.module;
    const page = pdfium.FPDF_LoadPage(doc, index);

    if (page === 0) {
      return { index, reason: "PDFium could not read this page" } satisfies UndrawnPdfPage;
    }

    const size = pixelSize(
      { width: pdfium.FPDF_GetPageWidthF(page), height: pdfium.FPDF_GetPageHeightF(page) },
      longSide,
    );

    instance.starved.value = false;

    const bitmap = pdfium.FPDFBitmap_Create(size.width, size.height, 0);

    if (bitmap === 0) {
      pdfium.FPDF_ClosePage(page);

      return {
        index,
        reason: "the page's pixels do not fit in the PDF engine's memory bound",
      } satisfies UndrawnPdfPage;
    }

    pdfium.FPDFBitmap_FillRect(bitmap, 0, 0, size.width, size.height, WHITE);
    pdfium.FPDF_RenderPageBitmap(
      bitmap,
      page,
      0,
      0,
      size.width,
      size.height,
      0,
      FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER,
    );

    const complete = !instance.starved.value;

    const pixels = {
      buffer: pdfium.FPDFBitmap_GetBuffer(bitmap),
      stride: pdfium.FPDFBitmap_GetStride(bitmap),
      width: size.width,
    };

    const bands = Arr.makeBy(Math.ceil(size.height / BAND_ROWS), (band) => band * BAND_ROWS);

    const png = yield* encodePng(
      size,
      Stream.map(Stream.fromIterable(bands), (top) =>
        bitmapRows(instance.heap(), pixels, top, Math.min(BAND_ROWS, size.height - top)),
      ),
      unavailable,
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          pdfium.FPDFBitmap_Destroy(bitmap);
          pdfium.FPDF_ClosePage(page);
        }),
      ),
    );

    return { index, png, ...size, complete } satisfies DrawnPdfPage;
  });

/**
 * Reads the job's bytes into PDFium's memory, at `pointer`: exactly `byteLength` of them. A read
 * that ends early (the engine's deadline) cancels the transfer without waiting for the cancel to
 * be answered: a peer that never answers keeps nothing here.
 */
const readInto = (instance: Engine, pointer: number, job: PdfPagesJob) =>
  Effect.acquireUseRelease(
    Effect.sync(() => job.pdf.getReader()),
    (reader) => {
      const from = (offset: number): Effect.Effect<number, AppError> =>
        Effect.flatMap(
          Effect.tryPromise({ try: () => reader.read(), catch: unavailable }),
          (next) => {
            if (next.done) return Effect.succeed(offset);

            const end = offset + next.value.byteLength;

            if (end > job.byteLength) {
              return Effect.fail(unreadable("The stored PDF is longer than its record says"));
            }

            instance.heap().set(next.value, pointer + offset);

            return from(end);
          },
        );

      return from(0).pipe(
        Effect.filterOrFail(
          (read) => read === job.byteLength,
          () => unreadable("The stored PDF is shorter than its record says"),
        ),
      );
    },
    (reader, exit) =>
      Effect.sync(() => {
        if (Exit.isSuccess(exit)) {
          reader.releaseLock();

          return;
        }

        reader.cancel().catch(() => undefined);
      }),
  );

/** Opens the PDF the job streams, draws its pages, and closes it. */
const drawJob = (instance: Engine, job: PdfPagesJob) =>
  Effect.acquireUseRelease(
    Effect.sync(() => instance.module.pdfium.wasmExports.malloc(Math.max(1, job.byteLength))),
    (pointer) =>
      Effect.gen(function* () {
        if (pointer === 0) return yield* tooLarge();

        yield* readInto(instance, pointer, job);

        const pdfium = instance.module;
        const doc = pdfium.FPDF_LoadMemDocument(pointer, job.byteLength, "");

        if (doc === 0) {
          const error = pdfium.FPDF_GetLastError();

          return yield* Arr.contains(PASSWORD_ERRORS, error)
            ? unreadable("The PDF is encrypted or password-protected")
            : unreadable(`PDFium could not open the PDF (error ${error})`);
        }

        return yield* Effect.gen(function* () {
          const pageCount = pdfium.FPDF_GetPageCount(doc);
          const wanted = Arr.filter(job.pages, (index) => index >= 0 && index < pageCount);

          const pages = yield* Effect.forEach(
            wanted,
            (index) => drawPage(instance, doc, index, job.longSide),
            { concurrency: 1 },
          );

          return {
            pageCount,
            drawn: Arr.filter(pages, (page): page is DrawnPdfPage => "png" in page),
            undrawn: Arr.filter(pages, (page): page is UndrawnPdfPage => "reason" in page),
          } satisfies DrawnPdfPages;
        }).pipe(Effect.ensuring(Effect.sync(() => pdfium.FPDF_CloseDocument(doc))));
      }),
    // After an abort the instance is dropped whole: its memory needs no freeing, and cannot have it.
    (pointer) =>
      Effect.sync(() => {
        if (pointer !== 0) instance.module.pdfium.wasmExports.free(pointer);
      }).pipe(Effect.catchDefect(() => Effect.void)),
  );

/** A RuntimeError from inside PDFium: an abort (out of memory) or a trap. */
const isTrap = (cause: unknown) => Predicate.isError(cause) && cause.name === "RuntimeError";

/**
 * An engine over a compiled PDFium module: `draw` makes an instance when it has none, draws the
 * job's pages, and drops the instance when it aborted or grew large.
 */
export const pdfiumEngine = <Instance, Imports extends EmscriptenImports = EmscriptenImports>(
  /** Instantiates the compiled PDFium module with these imports (WebAssembly.instantiate). */
  instantiateModule: (imports: Imports) => Promise<Instantiated<Instance>>,
  init: PdfiumInit<Instance, Imports>,
  options: { readonly deadlineMillis: number } = { deadlineMillis: PDF_PAGE_LIMITS.engineMillis },
) => {
  let current = Option.none<Engine>();
  const one = Semaphore.makeUnsafe(1);

  const instantiate = Effect.suspend(() => {
    const starved = { value: false };
    let memory = Option.none<WasmMemory>();
    // Emscripten waits for `ready` and never hears of a failed instantiation: this ends the wait.
    const failure = Deferred.makeUnsafe<never, AppError>();

    const overrides: PdfiumOverrides<Instance, Imports> = {
      instantiateWasm: (imports, ready) => {
        const grow = imports.env.emscripten_resize_heap;

        // Emscripten grows the memory by a fifth more than it asks for; past the bound PDFium is
        // told no, as on a full heap, and an overgrowth that would pass it stops at the bound.
        const bounded = (requested: number) => {
          if (requested > PDF_PAGE_LIMITS.heapBytes) {
            starved.value = true;

            return 0;
          }

          return Option.match(memory, {
            onNone: () => grow(requested),
            onSome: (own) => {
              const pages = Math.ceil((PDF_PAGE_LIMITS.heapBytes - own.buffer.byteLength) / PAGE);

              if (own.buffer.byteLength * OVERGROWTH <= PDF_PAGE_LIMITS.heapBytes || pages <= 0) {
                return grow(requested);
              }

              own.grow(pages);

              // Emscripten's views of the memory are made again for the size it now has.
              return grow(own.buffer.byteLength);
            },
          });
        };

        instantiateModule({
          ...imports,
          env: { ...imports.env, emscripten_resize_heap: bounded },
        }).then(
          (made) => {
            memory = Option.some(made.memory);
            ready(made.instance);
          },
          (cause) => {
            Deferred.doneUnsafe(failure, Effect.fail(unavailable(cause)));
            // Aborted, Emscripten stops waiting for the instance (and its reminder timer ends).
            Result.try({ try: () => imports.env._abort_js?.(), catch: unavailable });
          },
        );

        return {};
      },
    };

    const heap = () =>
      Option.match(memory, {
        onNone: () => new Uint8Array(0),
        onSome: (own) => new Uint8Array(own.buffer),
      });

    const started = Effect.tryPromise({ try: () => init(overrides), catch: unavailable });

    return Effect.raceFirst(started, Deferred.await(failure)).pipe(
      Effect.tap((module) =>
        Effect.try({ try: () => module.PDFiumExt_Init(), catch: unavailable }),
      ),
      Effect.map((module): Engine => ({ module, starved, heap })),
    );
  });

  const instance = Effect.suspend(() =>
    Option.match(current, {
      onSome: Effect.succeed,
      onNone: () =>
        Effect.tap(instantiate, (made) => Effect.sync(() => (current = Option.some(made)))),
    }),
  );

  const draw = (job: PdfPagesJob): Effect.Effect<DrawnPdfPages, AppError> =>
    one.withPermits(1)(
      Effect.gen(function* () {
        const used = yield* instance;

        const drop = Effect.sync(() => {
          current = Option.none();
        });

        return yield* drawJob(used, job).pipe(
          Effect.catchDefect((defect) =>
            isTrap(defect)
              ? Effect.andThen(
                  drop,
                  Effect.fail(
                    new AppError({
                      status: 422,
                      code: "pdf_too_complex",
                      message: `The PDF engine stopped on this PDF (it needs more than its ${PDF_PAGE_LIMITS.heapBytes / 1024 / 1024} MiB memory bound, or the file is damaged): ask for fewer pages, or other ones`,
                      cause: defect,
                    }),
                  ),
                )
              : Effect.andThen(drop, Effect.die(defect)),
          ),
          Effect.ensuring(
            Effect.suspend(() =>
              used.heap().byteLength > REUSE_BYTES || used.starved.value ? drop : Effect.void,
            ),
          ),
        );
      }).pipe(
        // No caller can interrupt the job where it runs (an RPC has no cancellation): it gives up
        // by itself, cancels the transfer it still reads, and frees the engine for the next job.
        Effect.timeoutOrElse({
          duration: Duration.millis(options.deadlineMillis),
          orElse: () =>
            Effect.fail(
              new AppError({
                status: 504,
                code: "render_timeout",
                message: `The pages were not drawn within ${options.deadlineMillis / 1000} s: ask for fewer pages at a time`,
              }),
            ),
        }),
      ),
    );

  return { draw };
};
