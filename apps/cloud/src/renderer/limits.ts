import { RENDER_LIMITS, type RenderLimits } from "manual/src/render/render.ts";

/** The bundled font; the layout and resvg must name the same one. */
export const FONT_FAMILY = "DejaVu Sans Mono";

/**
 * The service's limits, lower where an isolate's 128 MB ask for it: an image is decoded whole, at 4
 * bytes per pixel. Three full Nomad pages (2.6 million pixels each) still fit in one section, and so
 * does an image of the protocol's 10 MiB.
 */
export const CLOUD_LIMITS: RenderLimits = {
  ...RENDER_LIMITS,
  maxEmbeddedPixels: 8_000_000,
  maxEmbeddedBytes: 12 * 1024 * 1024,
};

/**
 * Rows drawn at a time, half a Nomad page. resvg needs two copies of what it draws: 105 MB for the
 * longest section in one piece, 10 MB for a band.
 */
export const BAND_ROWS = 936;
