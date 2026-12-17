// Which of a section's embedded images are drawn, and how large: the same limits for every typeface.

import { Option, Result } from "effect";

import { pngInfo } from "./png.ts";
import type { RenderLimits, SectionRenderInput } from "./render.ts";

interface EmbeddedImage {
  readonly png: Uint8Array;
  /** Displayed size: never enlarged, and scaled down to the measure and the height limit. */
  readonly width: number;
  readonly height: number;
  readonly pixels: number;
}

/** What one section may still embed. */
export const imageBudget = (
  input: Pick<SectionRenderInput, "annotationImage">,
  limits: RenderLimits,
  measure: number,
) => {
  let drawn = 0;
  let pixels = 0;
  let bytes = 0;

  return {
    drawn: () => drawn,

    /** The image at its displayed size, or the line that stands in for it. */
    find: (annotationId: string): Result.Result<EmbeddedImage, string> => {
      if (drawn >= limits.maxImages)
        return Result.fail(`[image omitted: at most ${limits.maxImages} per section]`);

      const found = Option.flatMap(Option.fromNullOr(input.annotationImage(annotationId)), (png) =>
        Option.map(pngInfo(png), (info) => ({ png, info })),
      );

      if (Option.isNone(found)) return Result.fail(`[missing image ${annotationId}]`);

      const { info, png } = found.value;
      const size = info.width * info.height;

      if (
        pixels + size > limits.maxEmbeddedPixels ||
        bytes + png.byteLength > limits.maxEmbeddedBytes
      )
        return Result.fail("[image omitted: too large to embed]");

      const scale = Math.min(1, measure / info.width, limits.maxImageHeight / info.height);

      return Result.succeed({
        png,
        width: info.width * scale,
        height: info.height * scale,
        pixels: size,
      });
    },

    /** Counts an image once it is known to fit on the page. */
    spend: (image: EmbeddedImage) => {
      drawn += 1;
      pixels += image.pixels;
      bytes += image.png.byteLength;
    },
  };
};
