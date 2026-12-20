// The port that turns a laid-out section into PNG bytes. Layout (render.ts) is portable, drawing is
// not: each platform provides this service. Node uses resvg's native binding (resvg.ts).

import { Context, type Effect } from "effect";

import type { AppError } from "../core/errors.ts";
import type { ImageSize } from "./inkOverlay.ts";
import type { SectionLayout, SectionRenderInput } from "./render.ts";

/** A stored PNG and the ink paths (inkOverlay.ts) to draw over it, in its pixels. */
export interface InkCompositeInput {
  readonly png: Uint8Array;
  readonly size: ImageSize;
  readonly paths: string;
}

/** Black-on-white handwriting detail SVG content (inkOverlay.ts) at `size`. */
export interface InkDetailInput {
  readonly size: ImageSize;
  readonly content: string;
}

export class Rasterizer extends Context.Service<
  Rasterizer,
  {
    readonly sectionPng: (input: SectionRenderInput) => Effect.Effect<Uint8Array, AppError>;
    readonly sectionLayout: (input: SectionRenderInput) => SectionLayout;
    /** The PNG with the ink drawn over it, the same size. */
    readonly inkCompositePng: (input: InkCompositeInput) => Effect.Effect<Uint8Array, AppError>;
    /** Black-on-white handwriting-only PNG drawn from vector paths. */
    readonly inkDetailPng: (input: InkDetailInput) => Effect.Effect<Uint8Array, AppError>;
  }
>()("manual/render/rasterizer") {}
