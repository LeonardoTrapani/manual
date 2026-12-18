// The renderer Worker as the space calls it. It is a Worker of its own because WebAssembly memory
// never shrinks: a large section would otherwise stay in the memory of the space that asked for it.
// It has no route, no storage and no binding; it sees one section's drawing and answers with a PNG.

import * as Cloudflare from "@alchemy.run/cloudflare";
import { type Effect, Schema } from "effect";
import type { Typeface } from "manual/src/core/document.ts";
import type { DrawnPdfPages, PdfPagesJob } from "manual/src/render/pdfPages.ts";

/** An image the drawing refers to by `href`, never fetched. */
export interface RenderImage {
  readonly href: string;
  readonly png: Uint8Array;
}

/** A horizontal part of the page, as an SVG of its own. */
interface RenderBand {
  readonly svg: string;
  readonly rows: number;
}

export interface RenderJob {
  /** Which fonts the drawing may use. */
  readonly typeface: Typeface;
  readonly width: number;
  /** From top to bottom, with nothing between them. */
  readonly bands: ReadonlyArray<RenderBand>;
  readonly images: ReadonlyArray<RenderImage>;
}

export class RenderFailed extends Schema.TaggedError<
  RenderFailed,
  { readonly brand: unique symbol }
>()("RenderFailed", { message: Schema.String, cause: Schema.Defect() }) {}

/** Draws one section. Over a service binding it is an Effect RPC: the space calls it as it is. */
export type Render = (job: RenderJob) => Effect.Effect<Uint8Array, RenderFailed>;

/**
 * The pages PDFium drew, or why it drew none: a refusal the agent should read (an unreadable PDF, one
 * too large for the engine's memory) crosses as an answer, as only a broken renderer is a failure.
 */
export type PdfPagesAnswer =
  | { readonly drawn: true; readonly pages: DrawnPdfPages }
  | {
      readonly drawn: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
    };

/** Pages of a PDF the job streams, drawn by PDFium (manual/src/render/pdfium.ts), as an Effect RPC. */
export type DrawPdfPages = (job: PdfPagesJob) => Effect.Effect<PdfPagesAnswer, RenderFailed>;

export class Renderer extends Cloudflare.Worker<
  Renderer,
  { readonly render: Render; readonly drawPdfPages: DrawPdfPages }
>()("Renderer") {}
