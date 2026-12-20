import { Effect, Layer } from "effect";
import * as Arr from "effect/Array";
import { DEFAULT_TYPEFACE } from "manual/src/core/document.ts";
import { AppError } from "manual/src/core/errors.ts";
import { compositeSvg, detailSvg } from "manual/src/render/inkOverlay.ts";
import {
  Rasterizer,
  type InkCompositeInput,
  type InkDetailInput,
} from "manual/src/render/rasterizer.ts";
import { layoutSection, type SectionRenderInput } from "manual/src/render/render.ts";

import type { Render, RenderJob } from "../renderer/contract.ts";
import { BAND_ROWS, CLOUD_LIMITS, FONT_FAMILY } from "../renderer/limits.ts";

/** resvg asks for an image by name only when the name is a URL; this one never resolves. */
const hrefOf = (annotationId: string) => `https://annotation.invalid/${annotationId}`;

const unavailable = (cause: unknown) =>
  new AppError({
    status: 503,
    code: "render_unavailable",
    message: "The section could not be drawn",
    cause,
  });

const layoutOf = (
  input: SectionRenderInput,
  href: (annotationId: string, png: Uint8Array) => string,
) => layoutSection(input, FONT_FAMILY, { limits: CLOUD_LIMITS, href });

/** The job that draws a section: its layout, and the images the layout kept. */
const jobOf = (input: SectionRenderInput): RenderJob => {
  const used = new Map<string, Uint8Array>();

  const href = (annotationId: string, png: Uint8Array) => {
    used.set(hrefOf(annotationId), png);

    return hrefOf(annotationId);
  };

  const { band, height, width } = layoutOf(input, href);

  const bands = Arr.makeBy(Math.ceil(height / BAND_ROWS), (index) => {
    const top = index * BAND_ROWS;
    const rows = Math.min(BAND_ROWS, height - top);

    return { svg: band(top, rows), rows };
  });

  return {
    typeface: input.typeface ?? DEFAULT_TYPEFACE,
    width,
    bands,
    images: Arr.map(Arr.fromIterable(used), ([name, png]) => ({ href: name, png })),
  };
};

/** The page image under its ink, a band at a time like a section: the renderer never holds more. */
const inkJobOf = ({ paths, png, size }: InkCompositeInput): RenderJob => {
  const href = "https://page.invalid/image.png";

  return {
    typeface: "mono",
    width: size.width,
    bands: Arr.makeBy(Math.ceil(size.height / BAND_ROWS), (index) => {
      const top = index * BAND_ROWS;
      const rows = Math.min(BAND_ROWS, size.height - top);

      return { svg: compositeSvg(size, href, paths, { top, rows }), rows };
    }),
    images: [{ href, png }],
  };
};

/** Black-on-white handwriting detail drawn a band at a time, with no embedded image. */
const detailJobOf = ({ content, size }: InkDetailInput): RenderJob => ({
  typeface: "mono",
  width: size.width,
  bands: Arr.makeBy(Math.ceil(size.height / BAND_ROWS), (index) => {
    const top = index * BAND_ROWS;
    const rows = Math.min(BAND_ROWS, size.height - top);

    return { svg: detailSvg(size, content, { top, rows }), rows };
  }),
  images: [],
});

/** Lays sections out here and has `render` (the renderer Worker, over RPC) draw them. */
export const remoteRasterizerLayer = (render: Render) =>
  Layer.succeed(Rasterizer, {
    // The space only learns that drawing failed, whatever failed: the layout, the call, the draw.
    sectionPng: Effect.fn("Rasterizer.sectionPng")((input: SectionRenderInput) =>
      Effect.suspend(() => render(jobOf(input))).pipe(
        Effect.mapError(unavailable),
        Effect.catchDefect((defect) => Effect.fail(unavailable(defect))),
      ),
    ),
    sectionLayout: (input: SectionRenderInput) => layoutOf(input, hrefOf),
    // An ink composite is drawn as a section is, with the same failure.
    inkCompositePng: Effect.fn("Rasterizer.inkCompositePng")((input: InkCompositeInput) =>
      Effect.suspend(() => render(inkJobOf(input))).pipe(
        Effect.mapError(unavailable),
        Effect.catchDefect((defect) => Effect.fail(unavailable(defect))),
      ),
    ),
    inkDetailPng: Effect.fn("Rasterizer.inkDetailPng")((input: InkDetailInput) =>
      Effect.suspend(() => render(detailJobOf(input))).pipe(
        Effect.mapError(unavailable),
        Effect.catchDefect((defect) => Effect.fail(unavailable(defect))),
      ),
    ),
  });
