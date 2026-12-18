// The port that draws pages of an uploaded PDF as PNGs for an agent (manual_read_pages). The PDF is
// drawn by PDFium, a standard engine (./pdfium.ts drives it); each platform provides this service:
// the renderer Worker on Cloudflare (apps/cloud/src/renderer/pdfium.ts), PDFium's own Node build in
// the tests' composition. Nothing here reads a file or a URL: the bytes come from the stored PDF.

import { Context, type Effect } from "effect";

import type { AppError } from "../core/errors.ts";

/**
 * What a drawing depends on besides the PDF and the page. A change to any of them is a new cache key
 * (src/mcp/pageReader.ts), so an image drawn before the change is never sent for one after it.
 */
export const PDF_PAGE_RENDER = {
  /** The engine and its exact build: `@embedpdf/pdfium` (pnpm-workspace.yaml). */
  engine: "pdfium/@embedpdf/pdfium@2.15.1",
  /** Bumped when the drawing code changes what it draws (flags, background, encoding). */
  version: 1,
  /**
   * Pixels of a page's longer side: about what vision models read without scaling an image down,
   * and enough for 9 pt text on an A4 page (about 1.9 px per point). A page is never larger than
   * LONG_SIDE × LONG_SIDE, however large its MediaBox: 2.46 million pixels, 9.8 MB as RGBA.
   */
  longSide: 1568,
} as const;

/** The bounds of one call and one drawing (docs/CLOUD.md, Limits). */
export const PDF_PAGE_LIMITS = {
  /**
   * Pages per call. Four pages at LONG_SIDE stay well inside an answer's 10 MiB of images even for
   * scanned pages, and one call holds the PDF in memory once for all of them.
   */
  pagesPerCall: 4,
  /**
   * The largest PDF drawn, in bytes. PDFium holds the whole file in its WebAssembly memory next to
   * what it parses and the page's pixels; with HEAP_BYTES that leaves about 24 MiB for those.
   * Uploads may be larger (50 MiB): such a PDF is refused here, its download (manual_export) stays.
   */
  pdfBytes: 40 * 1024 * 1024,
  /**
   * PDFium's WebAssembly memory may grow to this and no further, its own 16 MiB included. A page
   * that needs more (a huge image) is drawn without what did not fit, and said to be incomplete.
   */
  heapBytes: 64 * 1024 * 1024,
  /** How long one call may take to draw, the PDF's transfer included. */
  callMillis: 30_000,
  /**
   * How long the engine itself works on one job, reading the PDF included, before it gives up: a
   * little less than callMillis, so that its render_timeout reaches the caller before the caller
   * stops waiting, and its job slot is free again.
   */
  engineMillis: 28_000,
  /**
   * Drawn pages a workspace keeps cached, the oldest leaving first: at about 400 KB a page, some
   * 80 MB. Drawings of an earlier engine build leave as soon as a new one is cached.
   */
  cachedPages: 200,
} as const;

/** One drawn page: a PNG of the page as uploaded, no ink over it. */
export interface DrawnPdfPage {
  /** Zero-based, as PDFium counts. */
  readonly index: number;
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  /** False when something on the page did not fit in PDFium's memory and was left out. */
  readonly complete: boolean;
}

/** A page PDFium could not draw, and why, in words for the agent. */
export interface UndrawnPdfPage {
  readonly index: number;
  readonly reason: string;
}

export interface PdfPagesJob {
  /** The PDF's bytes, read once, in order: exactly `byteLength` of them. */
  readonly pdf: ReadableStream<Uint8Array>;
  readonly byteLength: number;
  /** Zero-based page indexes, at most PDF_PAGE_LIMITS.pagesPerCall; none to count the pages only. */
  readonly pages: ReadonlyArray<number>;
  readonly longSide: number;
}

export interface DrawnPdfPages {
  /** As PDFium counts the pages: the page count of record when the upload could not count them. */
  readonly pageCount: number;
  readonly drawn: ReadonlyArray<DrawnPdfPage>;
  readonly undrawn: ReadonlyArray<UndrawnPdfPage>;
}

export class PdfPageRenderer extends Context.Service<
  PdfPageRenderer,
  {
    /**
     * Draws the pages of the PDF the job streams. Fails `pdf_unreadable` when PDFium cannot open it,
     * and `render_unavailable` when the engine cannot be reached; a page index past the end is
     * neither drawn nor undrawn (the caller checks it against `pageCount`).
     */
    readonly draw: (job: PdfPagesJob) => Effect.Effect<DrawnPdfPages, AppError>;
  }
>()("manual/render/pdfPages/PdfPageRenderer") {}
