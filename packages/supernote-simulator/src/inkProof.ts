/**
 * Whether handwriting reached the agent: the image it received set against the same page rendered
 * blank and rendered with the ink. An image that only exists, or only has dark pixels, proves
 * nothing: a page sent before its strokes were saved is a valid PNG of the blank template.
 */

import { decodePng } from "./png.ts";
import type { RgbaImage } from "./types.ts";

/** How far apart two pixels must be, over red, green and blue, to count as different. */
const DIFFERENT = 96;

/** The fewest ink pixels a check needs, so a stray dot never passes for handwriting. */
const MIN_INK_PIXELS = 100;

/** Of the ink pixels, the share the received image must show as inked. */
const MIN_INKED_SHARE = 0.95;

/** Of the other pixels, the most that may differ from the blank page: it is the same page. */
const MAX_STRAY_SHARE = 0.01;

export interface InkComparison {
  /** Whether the received image is the inked page, not the blank one or another page. */
  readonly reached: boolean;
  /** Pixels where the blank and the inked render differ: where the strokes are. */
  readonly inkPixels: number;
  /** Of those, the ones the received image shows closer to the inked render. */
  readonly inked: number;
  /** Pixels away from the strokes where the received image differs from the blank page. */
  readonly stray: number;
  readonly detail: string;
}

const distance = (a: Uint8Array, b: Uint8Array, at: number) =>
  Math.abs((a[at] ?? 0) - (b[at] ?? 0)) +
  Math.abs((a[at + 1] ?? 0) - (b[at + 1] ?? 0)) +
  Math.abs((a[at + 2] ?? 0) - (b[at + 2] ?? 0));

/** Compares `received` (PNG bytes) with `blank` and `inked`, the same page without and with ink. */
export function compareInk(
  received: Uint8Array,
  blank: RgbaImage,
  inked: RgbaImage,
): InkComparison {
  const image = decodePng(received);
  const size = `${image.width}x${image.height}`;

  if (
    image.width !== inked.width ||
    image.height !== inked.height ||
    blank.width !== inked.width ||
    blank.height !== inked.height
  ) {
    return {
      reached: false,
      inkPixels: 0,
      inked: 0,
      stray: 0,
      detail: `received ${size}, expected ${inked.width}x${inked.height}`,
    };
  }

  let inkPixels = 0;
  let inkedCount = 0;
  let stray = 0;

  for (let at = 0; at < inked.data.length; at += 4) {
    if (distance(blank.data, inked.data, at) > DIFFERENT) {
      inkPixels += 1;

      if (distance(image.data, inked.data, at) < distance(image.data, blank.data, at)) {
        inkedCount += 1;
      }
    } else if (distance(image.data, blank.data, at) > DIFFERENT) {
      stray += 1;
    }
  }

  const others = inked.width * inked.height - inkPixels;

  const reached =
    inkPixels >= MIN_INK_PIXELS &&
    inkedCount >= inkPixels * MIN_INKED_SHARE &&
    stray <= others * MAX_STRAY_SHARE;

  return {
    reached,
    inkPixels,
    inked: inkedCount,
    stray,
    detail: `${inkedCount} of ${inkPixels} ink pixels inked, ${stray} stray pixels (${size})`,
  };
}
