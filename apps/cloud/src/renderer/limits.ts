import { SERIF_LIMITS, type RenderLimits } from "manual/src/render/render.ts";

/** The bundled font; the layout and resvg must name the same one. */
export const FONT_FAMILY = "DejaVu Sans Mono";

/**
 * The service's limits, lower where an isolate's 128 MB ask for it: an image is decoded whole, at 4
 * bytes per pixel. Three full Nomad pages (2.6 million pixels each) still fit in one section, and so
 * does an image of the protocol's 10 MiB. Serif uses this exact budget on both hosted and local.
 */
export const CLOUD_LIMITS: RenderLimits = SERIF_LIMITS;

/**
 * Rows drawn at a time, half a Nomad page. resvg needs two copies of what it draws: 105 MB for the
 * longest section in one piece, 10 MB for a band.
 */
export const BAND_ROWS = 936;
