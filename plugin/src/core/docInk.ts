import type {
  DrawableStrokePayload,
  SdkDataAccessor,
  SdkElement,
  SdkPoint,
  SupernoteHostBridge,
} from "./types";
import { sha256Hex } from "./crypto";

const ELEMENT_TYPE_STROKE = 0;

const EXPECTED_ASPECT_RATIO = 3 / 4;

const MAX_ASPECT_RATIO_ERROR = 0.01;

// Rounding only: the SDK documents coordinates inside 0..width and 0..height.
const REVIEW_POINT_MARGIN_PX = 2;

const CHUNK_SIZE = 512;

const MAX_INK_BYTES = 450 * 1024;

export type DocInkBlockReason =
  | "elements_unavailable"
  | "invalid_page_size"
  | "unsupported_elements"
  | "flag_draw_mismatch"
  | "incomplete_erase_trails"
  | "incomplete_points"
  | "coordinate_scale_mismatch"
  | "marks_missing_from_elements"
  | "marks_check_failed"
  | "read_error"
  | "no_visible_ink";

export interface DocInkExtractionOk {
  ok: true;
  strokes: DrawableStrokePayload[];
  strokeCount: number;
  segmentCount: number;
  erasedTrailCount: number;
  inkJson: string;
}

export interface DocInkExtractionBlocked {
  ok: false;
  reason: DocInkBlockReason;
  suggestLasso: true;
  userMessage: string;
}

export type DocInkExtractionResult = DocInkExtractionOk | DocInkExtractionBlocked;

export type ReviewPageInkInspection =
  | {
      status: "visible";
      strokes: DrawableStrokePayload[];
      strokeCount: number;
      segmentCount: number;
      erasedTrailCount: number;
      fingerprint: string;
    }
  | {
      status: "empty";
    }
  | {
      status: "erased";
      erasedTrailCount: number;
    }
  | {
      status: "unreadable";
      reason: string;
      message: string;
    };

/**
 * In sn-plugin-lib@0.2.5, ElementDataAccessor.size() returns -1 when the
 * underlying native list has length 0 (`if (result) { this._size = result }`).
 * Accept -1 and 0 as empty, positive integers as length, and reject invalid/corrupt values.
 */
export async function safeAccessorSize<T>(accessor?: SdkDataAccessor<T> | null): Promise<number> {
  if (!accessor) {
    return 0;
  }

  if (typeof accessor.size !== "function") {
    throw new Error("Accessor size() unavailable");
  }

  const n = await accessor.size();

  if (n === -1 || n === 0) {
    return 0;
  }

  if (typeof n === "number" && Number.isFinite(n) && Number.isInteger(n) && n > 0) {
    return n;
  }

  throw new Error(`Invalid accessor length: ${String(n)}`);
}

export async function readAllAccessorItems<T>(
  accessor: SdkDataAccessor<T>,
  total: number,
): Promise<T[]> {
  if (total <= 0) {
    return [];
  }

  const out: T[] = [];

  for (let start = 0; start < total; start += CHUNK_SIZE) {
    const count = Math.min(CHUNK_SIZE, total - start);
    const chunk = await accessor.getRange(start, count);

    if (!Array.isArray(chunk)) {
      throw new Error("Invalid getRange response");
    }

    for (const item of chunk) {
      out.push(item);
    }
  }

  return out;
}

const PEN_MIN_WIDTH = 1.6;

const PEN_MAX_WIDTH = 3.6;

const PEN_THICKNESS_CEILING = 655;

const MARKER_MIN_WIDTH = 6;

const MARKER_MAX_WIDTH = 16;

const MARKER_THICKNESS_CEILING = 1000;

function rawPenWidth(isMarker: boolean, baseThickness: number): number {
  const minWidth = isMarker ? MARKER_MIN_WIDTH : PEN_MIN_WIDTH;
  const maxWidth = isMarker ? MARKER_MAX_WIDTH : PEN_MAX_WIDTH;
  const ceiling = isMarker ? MARKER_THICKNESS_CEILING : PEN_THICKNESS_CEILING;
  const ratio = Math.min(1, Math.log1p(baseThickness) / Math.log1p(ceiling));

  return minWidth + (maxWidth - minWidth) * ratio;
}

/** Legacy width mapping kept solely for backwards-compatible on-device page fingerprints. */
function legacyPenWidth(penType: number, thickness: number): number {
  const isMarker = penType === 11;
  const baseThickness = Number.isFinite(thickness) && thickness > 0 ? thickness : 3;

  return isMarker
    ? Math.max(8, Math.min(36, baseThickness >= 10 ? baseThickness * 0.45 : baseThickness * 3))
    : Math.max(2, Math.min(18, baseThickness >= 20 ? baseThickness * 0.16 : baseThickness));
}

export function mapPenStyle(penColor: number, penType: number, thickness: number) {
  // Supernote penColor constants: 0x00=black, 0x9D=dark gray, 0xC9=light gray, 0xFE=white
  let color = 0xff000000;

  if (penColor === 0x9d) {
    color = 0xff4a4a4a;
  } else if (penColor === 0xc9) {
    color = 0xff9a9a9a;
  } else if (penColor === 0xfe) {
    color = 0xffffffff;
  }

  // penType: 11 = marker/highlighter, 1 = pressure pen, 10 = fineliner, 15 = calligraphy
  const isMarker = penType === 11;
  const alpha = isMarker ? 110 : 255;
  const baseThickness = Number.isFinite(thickness) && thickness > 0 ? thickness : 3;

  // Map Supernote thickness units into crisp, legible pixel widths so baked handwriting never
  // fuses into solid blobs on ~1184-1404px pages.
  const rawWidth = rawPenWidth(isMarker, baseThickness);
  const minWidth = isMarker ? MARKER_MIN_WIDTH : PEN_MIN_WIDTH;
  const maxWidth = isMarker ? MARKER_MAX_WIDTH : PEN_MAX_WIDTH;
  const width = Math.round(Math.max(minWidth, Math.min(maxWidth, rawWidth)) * 10) / 10;

  // ReadableNativeMap.getInt saturates unsigned ARGB above Integer.MAX_VALUE.
  return { color: color | 0, alpha, width };
}

function isPointWithinPage(pt: SdkPoint, width: number, height: number): boolean {
  if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
    return false;
  }

  const marginX = Math.max(64, width * 0.25);
  const marginY = Math.max(64, height * 0.25);

  return (
    pt.x >= -marginX && pt.x <= width + marginX && pt.y >= -marginY && pt.y <= height + marginY
  );
}

export function isThreeByFourPage(width: number, height: number): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return false;
  }

  const ratio = width / height;

  return Math.abs(ratio - EXPECTED_ASPECT_RATIO) / EXPECTED_ASPECT_RATIO <= MAX_ASPECT_RATIO_ERROR;
}

function isReviewPointWithinPage(pt: SdkPoint, width: number, height: number): boolean {
  if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
    return false;
  }

  return (
    pt.x >= -REVIEW_POINT_MARGIN_PX &&
    pt.x <= width + REVIEW_POINT_MARGIN_PX &&
    pt.y >= -REVIEW_POINT_MARGIN_PX &&
    pt.y <= height + REVIEW_POINT_MARGIN_PX
  );
}

function describeUnsupportedElementType(elementType: number): string {
  switch (elementType) {
    case 100:
      return "title";
    case 200:
      return "picture";
    case 500:
      return "text box";
    case 501:
    case 502:
      return "digest";
    case 600:
      return "link";
    case 700:
      return "geometry shape";
    case 800:
      return "star mark";
    default:
      return `unsupported element (${elementType})`;
  }
}

function computeStrokesFingerprint(
  strokes: DrawableStrokePayload[],
  legacyWidths: number[],
): string {
  const canonical = strokes.map((s, index) => ({
    c: s.color >>> 0, // Keep the original unsigned fingerprint encoding.
    a: s.alpha,
    w: Math.round((legacyWidths[index] ?? s.width) * 10),
    s: s.segments.map((seg) => seg.map(([x, y]) => [Math.round(x), Math.round(y)])),
  }));

  return sha256Hex(JSON.stringify(canonical));
}

async function recycleElements(host: SupernoteHostBridge, elements: SdkElement[]): Promise<void> {
  for (const el of elements) {
    try {
      if (el.recycle) {
        await el.recycle();
      } else if (el.uuid) {
        host.recycleElement(el.uuid);
      }
    } catch {
      // Best-effort native element cache cleanup
    }
  }
}

function isBooleanFlag(value: boolean | null | undefined): boolean {
  return value === true || value === false;
}

function isValidTrailNum(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isInteger(value) && value >= 0;
}

async function collectReviewErasedTrails(
  elements: SdkElement[],
): Promise<
  | { ok: true; erasedTrailNums: Set<number>; eraserElementUuids: Set<string> }
  | { ok: false; reason: string; message: string }
> {
  const erasedTrailNums = new Set<number>();
  const eraserElementUuids = new Set<string>();
  const nonEraserTrailCounts = new Map<number, number>();
  let hasInvalidNonEraserTrailNum = false;

  for (const el of elements) {
    if (el.type !== ELEMENT_TYPE_STROKE) {
      const label = describeUnsupportedElementType(el.type);

      return {
        ok: false,
        reason: "unsupported_elements",
        message: `Page contains a ${label} that cannot be included reliably in a review.`,
      };
    }

    const stroke = el.stroke;

    if (!stroke) {
      return {
        ok: false,
        reason: "incomplete_stroke_data",
        message: "Missing stroke data on this page.",
      };
    }

    const eraseSize = await safeAccessorSize(stroke.eraseLineTrailNums);

    if (eraseSize > 0 && stroke.eraseLineTrailNums) {
      eraserElementUuids.add(el.uuid);
      const erasedNums = await readAllAccessorItems(stroke.eraseLineTrailNums, eraseSize);

      if (erasedNums.length !== eraseSize || erasedNums.some((num) => !isValidTrailNum(num))) {
        return {
          ok: false,
          reason: "incomplete_erase_trails",
          message: "Incomplete erased-stroke data on this page.",
        };
      }

      for (const num of erasedNums) {
        erasedTrailNums.add(num);
      }
    } else if (isValidTrailNum(el.numInPage)) {
      nonEraserTrailCounts.set(el.numInPage, (nonEraserTrailCounts.get(el.numInPage) ?? 0) + 1);
    } else {
      hasInvalidNonEraserTrailNum = true;
    }
  }

  if (erasedTrailNums.size > 0) {
    if (hasInvalidNonEraserTrailNum) {
      return {
        ok: false,
        reason: "incomplete_erase_trails",
        message: "Incomplete erased-stroke data on this page.",
      };
    }

    for (const num of erasedTrailNums) {
      if (nonEraserTrailCounts.get(num) !== 1) {
        return {
          ok: false,
          reason: "incomplete_erase_trails",
          message: "Incomplete erased-stroke data on this page.",
        };
      }
    }
  }

  return { ok: true, erasedTrailNums, eraserElementUuids };
}

async function extractVisibleReviewStrokes(
  elements: SdkElement[],
  erasedTrailNums: Set<number>,
  eraserElementUuids: Set<string>,
  pageSize: { width: number; height: number },
): Promise<
  | {
      ok: true;
      strokes: DrawableStrokePayload[];
      legacyWidths: number[];
      totalSegments: number;
    }
  | { ok: false; reason: string; message: string }
> {
  const drawableStrokes: DrawableStrokePayload[] = [];
  const legacyWidths: number[] = [];
  let totalSegments = 0;

  for (const el of elements) {
    if (eraserElementUuids.has(el.uuid)) {
      continue;
    }

    if (Number.isFinite(el.numInPage) && erasedTrailNums.has(el.numInPage)) {
      continue;
    }

    const stroke = el.stroke;

    if (!stroke?.points) {
      return {
        ok: false,
        reason: "incomplete_points",
        message: "Stroke points are unavailable on this page.",
      };
    }

    const pointCount = await safeAccessorSize(stroke.points);
    const flagCount = await safeAccessorSize(stroke.flagDraw);

    if (pointCount <= 0) {
      if (flagCount > 0) {
        return {
          ok: false,
          reason: "flag_draw_mismatch",
          message: "Ambiguous erased-stroke state on this page.",
        };
      }

      continue;
    }

    const points = await readAllAccessorItems(stroke.points, pointCount);

    if (
      points.length !== pointCount ||
      points.some((pt) => !pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y))
    ) {
      return {
        ok: false,
        reason: "incomplete_points",
        message: "Partial stroke data on this page.",
      };
    }

    let flags: boolean[] | null = null;

    if (flagCount > 0 && stroke.flagDraw) {
      if (flagCount !== pointCount) {
        return {
          ok: false,
          reason: "flag_draw_mismatch",
          message: "Ambiguous erased-stroke state on this page.",
        };
      }

      flags = await readAllAccessorItems(stroke.flagDraw, flagCount);

      if (flags.length !== pointCount || flags.some((f) => !isBooleanFlag(f))) {
        return {
          ok: false,
          reason: "flag_draw_mismatch",
          message: "Incomplete erased-stroke state on this page.",
        };
      }
    }

    const segments: Array<Array<[number, number]>> = [];
    let current: Array<[number, number]> = [];

    for (let i = 0; i < points.length; i++) {
      const pt = points[i];

      if (!pt) {
        continue;
      }

      const visible = flags ? flags[i] === true : true;

      if (!visible) {
        if (current.length > 0) {
          segments.push(current);
          current = [];
        }

        continue;
      }

      if (!isReviewPointWithinPage(pt, pageSize.width, pageSize.height)) {
        return {
          ok: false,
          reason: "coordinates_off_page",
          message: "Stroke coordinates fall outside the page bounds.",
        };
      }

      current.push([pt.x, pt.y]);
    }

    if (current.length > 0) {
      segments.push(current);
    }

    if (segments.length > 0) {
      const penType = stroke.penType ?? 10;
      const thickness = el.thickness ?? 3;
      const style = mapPenStyle(stroke.penColor ?? 0, penType, thickness);
      drawableStrokes.push({
        color: style.color,
        alpha: style.alpha,
        width: style.width,
        segments,
      });
      legacyWidths.push(legacyPenWidth(penType, thickness));
      totalSegments += segments.length;
    }
  }

  return { ok: true, strokes: drawableStrokes, legacyWidths, totalSegments };
}

/**
 * Inspects a single PDF page for whole-plan review capture, cleanly separating:
 * - visible strokes (sendable, with deterministic fingerprint)
 * - empty page (no elements)
 * - erased page (elements exist, all strokes erased -> skip)
 * - unreadable page (unsupported elements, partial data, non-3:4 page, off-page coordinates -> ask)
 *
 * `expectedCount` is what getElementCounts reported, or null when it is unknown. Fewer elements than
 * that means strokes are missing, so the page is unreadable rather than empty.
 *
 * Always recycles every native element on every path.
 */
export async function inspectDocPageInk(
  host: SupernoteHostBridge,
  filePath: string,
  page: number,
  pageSize: { width: number; height: number } | null,
  expectedCount: number | null,
  kind: "plan" | "pdf" = "plan",
): Promise<ReviewPageInkInspection> {
  let elements: SdkElement[] = [];

  try {
    const resp = await host.getElements(page, filePath);

    if (!resp?.success || !Array.isArray(resp.result)) {
      return {
        status: "unreadable",
        reason: "elements_unavailable",
        message: "Could not read annotations on this page.",
      };
    }

    elements = resp.result;

    if (expectedCount !== null && elements.length < expectedCount) {
      return {
        status: "unreadable",
        reason: "incomplete_elements",
        message: "Some annotations on this page could not be read.",
      };
    }

    if (elements.length === 0) {
      return { status: "empty" };
    }

    if (
      !pageSize ||
      !Number.isFinite(pageSize.width) ||
      !Number.isFinite(pageSize.height) ||
      pageSize.width <= 0 ||
      pageSize.height <= 0
    ) {
      return {
        status: "unreadable",
        reason: "invalid_page_size",
        message: "Could not read page dimensions.",
      };
    }

    if (kind === "plan" && !isThreeByFourPage(pageSize.width, pageSize.height)) {
      return {
        status: "unreadable",
        reason: "page_aspect_mismatch",
        message: "Page shape is not 3:4 (possibly zoomed, cropped, or rotated).",
      };
    }

    const pass1 = await collectReviewErasedTrails(elements);

    if (!pass1.ok) {
      return { status: "unreadable", reason: pass1.reason, message: pass1.message };
    }

    const pass2 = await extractVisibleReviewStrokes(
      elements,
      pass1.erasedTrailNums,
      pass1.eraserElementUuids,
      pageSize,
    );

    if (!pass2.ok) {
      return { status: "unreadable", reason: pass2.reason, message: pass2.message };
    }

    if (pass2.strokes.length === 0) {
      return { status: "erased", erasedTrailCount: pass1.erasedTrailNums.size };
    }

    return {
      status: "visible",
      strokes: pass2.strokes,
      strokeCount: pass2.strokes.length,
      segmentCount: pass2.totalSegments,
      erasedTrailCount: pass1.erasedTrailNums.size,
      fingerprint: computeStrokesFingerprint(pass2.strokes, pass2.legacyWidths),
    };
  } catch {
    return {
      status: "unreadable",
      reason: "read_error",
      message: "Error reading annotations on this page.",
    };
  } finally {
    await recycleElements(host, elements);
  }
}

/**
 * Ink JSON in the pixels of the uploaded page image. Strokes are read in the pixels of getPageSize,
 * which is not always the size of the image the device really rendered.
 */
export function buildReviewInkJson(
  strokes: DrawableStrokePayload[],
  pageSize: { width: number; height: number },
  imageSize: { width: number; height: number },
): string {
  const scaleX = imageSize.width / pageSize.width;
  const scaleY = imageSize.height / pageSize.height;
  const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value));

  return buildCompactInkJson(
    strokes.map((s) => ({
      ...s,
      width: (s.width * (scaleX + scaleY)) / 2,
      segments: s.segments.map((seg) =>
        seg.map(([x, y]): [number, number] => [
          clamp(x * scaleX, imageSize.width),
          clamp(y * scaleY, imageSize.height),
        ]),
      ),
    })),
  );
}

function buildCompactInkJson(strokes: DrawableStrokePayload[]): string {
  const simplified = strokes.map((s) => ({
    width: Math.round(s.width * 10) / 10,
    segments: s.segments.map((seg) => seg.map(([x, y]) => [Math.round(x), Math.round(y)])),
  }));

  const json = JSON.stringify({ coordSpace: "android_px", strokes: simplified });

  if (json.length <= MAX_INK_BYTES) {
    return json;
  }

  // Downsample points evenly if stroke data exceeds the 512 KB server limit
  const decimated = simplified.map((s) => ({
    width: s.width,
    segments: s.segments.map((seg) => {
      if (seg.length <= 4) return seg;
      const step = Math.max(2, Math.ceil(seg.length / 64));
      const out: number[][] = [];

      for (let i = 0; i < seg.length; i += step) {
        out.push(seg[i]);
      }

      if (out[out.length - 1] !== seg[seg.length - 1]) {
        out.push(seg[seg.length - 1]);
      }

      return out;
    }),
  }));

  const smaller = JSON.stringify({ coordSpace: "android_px", strokes: decimated });

  return smaller.length <= MAX_INK_BYTES
    ? smaller
    : JSON.stringify({ coordSpace: "android_px", truncated: true });
}

/**
 * Extracts visible, non-erased handwriting strokes from a DOC page via
 * PluginFileAPI.getElements(page, notePath) + ElementDataAccessor.
 *
 * If anything is ambiguous (missing elements, erased/flagDraw mismatch,
 * unsupported element types, EMR/pixel scale mismatch, or missing marks),
 * blocks sending and proposes using Lasso (generateLassoPreview).
 */
export async function extractDocPageInk(
  host: SupernoteHostBridge,
  filePath: string,
  page: number,
  pageSize: { width: number; height: number },
): Promise<DocInkExtractionResult> {
  if (
    !pageSize ||
    !Number.isFinite(pageSize.width) ||
    !Number.isFinite(pageSize.height) ||
    pageSize.width <= 0 ||
    pageSize.height <= 0
  ) {
    return {
      ok: false,
      reason: "invalid_page_size",
      suggestLasso: true,
      userMessage:
        "Invalid DOC page dimensions. Select your marks with Lasso and tap Send from the Lasso toolbar.",
    };
  }

  let elements: SdkElement[] = [];

  try {
    const resp = await host.getElements(page, filePath);

    if (!resp?.success || !Array.isArray(resp.result)) {
      return {
        ok: false,
        reason: "elements_unavailable",
        suggestLasso: true,
        userMessage:
          "Could not reliably read handwriting on this DOC page. Use Lasso and tap Send to capture the exact image.",
      };
    }

    elements = resp.result;

    // Pass 1: collect erased trail numbers from eraser trails.
    const erasedTrailNums = new Set<number>();
    const eraserElementUuids = new Set<string>();
    const nonEraserTrailCounts = new Map<number, number>();
    let hasInvalidNonEraserTrailNum = false;

    for (const el of elements) {
      if (el.type !== ELEMENT_TYPE_STROKE) {
        return {
          ok: false,
          reason: "unsupported_elements",
          suggestLasso: true,
          userMessage:
            "This DOC page contains non-stroke annotations. Use Lasso and tap Send to capture them accurately.",
        };
      }

      const stroke = el.stroke;

      if (!stroke) {
        return {
          ok: false,
          reason: "incomplete_points",
          suggestLasso: true,
          userMessage:
            "Missing stroke data on this DOC page. Use Lasso and tap Send to capture the exact image.",
        };
      }

      const eraseSize = await safeAccessorSize(stroke.eraseLineTrailNums);

      if (eraseSize > 0 && stroke.eraseLineTrailNums) {
        eraserElementUuids.add(el.uuid);
        const erasedNums = await readAllAccessorItems(stroke.eraseLineTrailNums, eraseSize);

        if (erasedNums.length !== eraseSize || erasedNums.some((num) => !isValidTrailNum(num))) {
          return {
            ok: false,
            reason: "incomplete_erase_trails",
            suggestLasso: true,
            userMessage:
              "Incomplete erased-stroke list on this DOC page. Use Lasso and tap Send to avoid sending erased strokes.",
          };
        }

        for (const num of erasedNums) {
          erasedTrailNums.add(num);
        }
      } else if (isValidTrailNum(el.numInPage)) {
        nonEraserTrailCounts.set(el.numInPage, (nonEraserTrailCounts.get(el.numInPage) ?? 0) + 1);
      } else {
        hasInvalidNonEraserTrailNum = true;
      }
    }

    if (
      erasedTrailNums.size > 0 &&
      (hasInvalidNonEraserTrailNum ||
        Array.from(erasedTrailNums).some((num) => nonEraserTrailCounts.get(num) !== 1))
    ) {
      return {
        ok: false,
        reason: "incomplete_erase_trails",
        suggestLasso: true,
        userMessage:
          "Incomplete erased-stroke list on this DOC page. Use Lasso and tap Send to avoid sending erased strokes.",
      };
    }

    // Pass 2: read visible points for non-erased strokes, splitting by flagDraw.
    const drawableStrokes: DrawableStrokePayload[] = [];
    let totalSegments = 0;

    for (const el of elements) {
      if (eraserElementUuids.has(el.uuid)) {
        continue;
      }

      if (typeof el.numInPage === "number" && erasedTrailNums.has(el.numInPage)) {
        continue;
      }

      const stroke = el.stroke;

      if (!stroke?.points) {
        return {
          ok: false,
          reason: "incomplete_points",
          suggestLasso: true,
          userMessage: "Stroke points unavailable on this DOC page. Use Lasso and tap Send.",
        };
      }

      const pointCount = await safeAccessorSize(stroke.points);
      const flagCount = await safeAccessorSize(stroke.flagDraw);

      if (pointCount <= 0) {
        if (flagCount > 0) {
          return {
            ok: false,
            reason: "flag_draw_mismatch",
            suggestLasso: true,
            userMessage:
              "Ambiguous erased-stroke state on this DOC page. Use Lasso and tap Send to send only visible marks.",
          };
        }

        continue;
      }

      const points = await readAllAccessorItems(stroke.points, pointCount);

      if (
        points.length !== pointCount ||
        points.some(
          (pt) =>
            !pt ||
            typeof pt.x !== "number" ||
            typeof pt.y !== "number" ||
            !Number.isFinite(pt.x) ||
            !Number.isFinite(pt.y),
        )
      ) {
        return {
          ok: false,
          reason: "incomplete_points",
          suggestLasso: true,
          userMessage:
            "Partial stroke read on this DOC page. Use Lasso and tap Send to avoid missing strokes.",
        };
      }

      let flags: boolean[] | null = null;

      if (flagCount > 0 && stroke.flagDraw) {
        if (flagCount !== pointCount) {
          return {
            ok: false,
            reason: "flag_draw_mismatch",
            suggestLasso: true,
            userMessage:
              "Ambiguous erased-stroke state on this DOC page. Use Lasso and tap Send to send only visible marks.",
          };
        }

        flags = await readAllAccessorItems(stroke.flagDraw, flagCount);

        if (flags.length !== pointCount || flags.some((f) => typeof f !== "boolean")) {
          return {
            ok: false,
            reason: "flag_draw_mismatch",
            suggestLasso: true,
            userMessage:
              "Incomplete erased-stroke state on this DOC page. Use Lasso and tap Send to send only visible marks.",
          };
        }
      }

      const segments: Array<Array<[number, number]>> = [];
      let current: Array<[number, number]> = [];

      for (let i = 0; i < points.length; i++) {
        const pt = points[i];
        const visible = flags ? flags[i] === true : true;

        if (!visible) {
          if (current.length > 0) {
            segments.push(current);
            current = [];
          }

          continue;
        }

        if (!isPointWithinPage(pt, pageSize.width, pageSize.height)) {
          return {
            ok: false,
            reason: "coordinate_scale_mismatch",
            suggestLasso: true,
            userMessage:
              "Stroke coordinates do not match the DOC page dimensions. Use Lasso and tap Send.",
          };
        }

        current.push([pt.x, pt.y]);
      }

      if (current.length > 0) {
        segments.push(current);
      }

      if (segments.length > 0) {
        const style = mapPenStyle(stroke.penColor ?? 0, stroke.penType ?? 10, el.thickness ?? 3);
        drawableStrokes.push({
          color: style.color,
          alpha: style.alpha,
          width: style.width,
          segments,
        });
        totalSegments += segments.length;
      }
    }

    if (drawableStrokes.length === 0) {
      // Double-check getMarkPages: never ignore failure; block as ambiguous if marks exist or check fails.
      const marksResp = await host.getMarkPages(filePath);

      if (!marksResp?.success || !Array.isArray(marksResp.result)) {
        return {
          ok: false,
          reason: "marks_check_failed",
          suggestLasso: true,
          userMessage:
            "Could not check whether this DOC page has annotations. Use Lasso and tap Send.",
        };
      }

      if (marksResp.result.includes(page)) {
        return {
          ok: false,
          reason: "marks_missing_from_elements",
          suggestLasso: true,
          userMessage:
            "This DOC page has annotations, but its strokes could not be read. Select your marks with Lasso and tap Send.",
        };
      }

      return {
        ok: false,
        reason: "no_visible_ink",
        suggestLasso: true,
        userMessage:
          "No visible strokes found on this DOC page. Draw on the page first, or use Lasso and tap Send.",
      };
    }

    return {
      ok: true,
      strokes: drawableStrokes,
      strokeCount: drawableStrokes.length,
      segmentCount: totalSegments,
      erasedTrailCount: erasedTrailNums.size,
      inkJson: buildCompactInkJson(drawableStrokes),
    };
  } catch {
    return {
      ok: false,
      reason: "read_error",
      suggestLasso: true,
      userMessage:
        "Error reading strokes on this DOC page. Use Lasso and tap Send to capture your marks accurately.",
    };
  } finally {
    for (const el of elements) {
      try {
        if (typeof el.recycle === "function") {
          await el.recycle();
        } else if (el.uuid) {
          host.recycleElement(el.uuid);
        }
      } catch {
        // Best-effort native element cache cleanup
      }
    }
  }
}
