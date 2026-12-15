import type {
  DrawableStrokePayload,
  SdkDataAccessor,
  SdkElement,
  SdkPoint,
  SupernoteHostBridge,
} from './types';

const ELEMENT_TYPE_STROKE = 0;
const CHUNK_SIZE = 512;
const MAX_INK_BYTES = 450 * 1024;

export type DocInkBlockReason =
  | 'elements_unavailable'
  | 'invalid_page_size'
  | 'unsupported_elements'
  | 'flag_draw_mismatch'
  | 'incomplete_points'
  | 'coordinate_scale_mismatch'
  | 'marks_missing_from_elements'
  | 'no_visible_ink';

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

/**
 * In sn-plugin-lib@0.2.5, ElementDataAccessor.size() returns -1 when the
 * underlying native list has length 0 (`if (result) { this._size = result }`).
 * Treat any value <= 0 as an empty list.
 */
export async function safeAccessorSize<T>(accessor?: SdkDataAccessor<T> | null): Promise<number> {
  if (!accessor || typeof accessor.size !== 'function') {
    return 0;
  }
  const n = await accessor.size();
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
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
    if (Array.isArray(chunk)) {
      for (const item of chunk) {
        out.push(item);
      }
    }
  }
  return out;
}

function mapPenStyle(penColor: number, penType: number, thickness: number): {
  color: number;
  alpha: number;
  width: number;
} {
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
  // Convert Supernote thickness units (typically 1..100 or px) into sensible pixel stroke width
  const width = isMarker
    ? Math.max(8, Math.min(36, baseThickness >= 10 ? baseThickness * 0.45 : baseThickness * 3))
    : Math.max(2, Math.min(18, baseThickness >= 20 ? baseThickness * 0.16 : baseThickness));

  return { color, alpha, width };
}

function isPointWithinPage(pt: SdkPoint, width: number, height: number): boolean {
  if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
    return false;
  }
  const marginX = Math.max(64, width * 0.25);
  const marginY = Math.max(64, height * 0.25);
  return (
    pt.x >= -marginX &&
    pt.x <= width + marginX &&
    pt.y >= -marginY &&
    pt.y <= height + marginY
  );
}

function buildCompactInkJson(strokes: DrawableStrokePayload[]): string {
  const simplified = strokes.map((s) => ({
    width: Math.round(s.width * 10) / 10,
    segments: s.segments.map((seg) =>
      seg.map(([x, y]) => [Math.round(x), Math.round(y)]),
    ),
  }));
  const json = JSON.stringify({ coordSpace: 'android_px', strokes: simplified });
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
  const smaller = JSON.stringify({ coordSpace: 'android_px', strokes: decimated });
  return smaller.length <= MAX_INK_BYTES ? smaller : JSON.stringify({ coordSpace: 'android_px', truncated: true });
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
      reason: 'invalid_page_size',
      suggestLasso: true,
      userMessage:
        'Dimensioni pagina DOC non valide. Seleziona i tuoi segni con il Lazo e premi Invia dal menu Lazo.',
    };
  }

  let elements: SdkElement[] = [];
  try {
    const resp = await host.getElements(page, filePath);
    if (!resp?.success || !Array.isArray(resp.result)) {
      return {
        ok: false,
        reason: 'elements_unavailable',
        suggestLasso: true,
        userMessage:
          'Impossibile leggere con certezza l’inchiostro del documento DOC. Usa il Lazo e premi Invia per inviare l’immagine esatta.',
      };
    }
    elements = resp.result;

    // Pass 1: collect erased trail numbers from eraser trails.
    const erasedTrailNums = new Set<number>();
    const eraserElementUuids = new Set<string>();

    for (const el of elements) {
      if (el.type !== ELEMENT_TYPE_STROKE) {
        return {
          ok: false,
          reason: 'unsupported_elements',
          suggestLasso: true,
          userMessage:
            'La pagina DOC contiene annotazioni non a tratto semplice. Usa il Lazo e premi Invia per acquisirle fedelmente.',
        };
      }
      const stroke = el.stroke;
      if (!stroke) {
        continue;
      }
      const eraseSize = await safeAccessorSize(stroke.eraseLineTrailNums);
      if (eraseSize > 0 && stroke.eraseLineTrailNums) {
        eraserElementUuids.add(el.uuid);
        const erasedNums = await readAllAccessorItems(stroke.eraseLineTrailNums, eraseSize);
        for (const num of erasedNums) {
          if (typeof num === 'number' && Number.isFinite(num)) {
            erasedTrailNums.add(num);
          }
        }
      }
    }

    // Pass 2: read visible points for non-erased strokes, splitting by flagDraw.
    const drawableStrokes: DrawableStrokePayload[] = [];
    let totalSegments = 0;

    for (const el of elements) {
      if (eraserElementUuids.has(el.uuid)) {
        continue;
      }
      if (typeof el.numInPage === 'number' && erasedTrailNums.has(el.numInPage)) {
        continue;
      }
      const stroke = el.stroke;
      if (!stroke?.points) {
        continue;
      }

      const pointCount = await safeAccessorSize(stroke.points);
      if (pointCount <= 0) {
        continue;
      }
      const points = await readAllAccessorItems(stroke.points, pointCount);
      if (points.length !== pointCount) {
        return {
          ok: false,
          reason: 'incomplete_points',
          suggestLasso: true,
          userMessage:
            'Lettura parziale dei tratti sulla pagina DOC. Usa il Lazo e premi Invia per evitare tratti mancanti.',
        };
      }

      const flagCount = await safeAccessorSize(stroke.flagDraw);
      let flags: boolean[] | null = null;
      if (flagCount > 0 && stroke.flagDraw) {
        flags = await readAllAccessorItems(stroke.flagDraw, flagCount);
        if (flags.length !== pointCount) {
          return {
            ok: false,
            reason: 'flag_draw_mismatch',
            suggestLasso: true,
            userMessage:
              'Stato dei tratti cancellati ambiguo su questa pagina DOC. Usa il Lazo e premi Invia per inviare solo i segni visibili.',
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
            reason: 'coordinate_scale_mismatch',
            suggestLasso: true,
            userMessage:
              'Le coordinate dei tratti non corrispondono alle dimensioni pagina DOC. Usa il Lazo e premi Invia.',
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
      // Double-check getMarkPages: if the DOC reports marks on this page yet we got 0 strokes, block as ambiguous.
      try {
        const marksResp = await host.getMarkPages(filePath);
        if (marksResp?.success && Array.isArray(marksResp.result) && marksResp.result.includes(page)) {
          return {
            ok: false,
            reason: 'marks_missing_from_elements',
            suggestLasso: true,
            userMessage:
              'La pagina DOC risulta annotata ma i tratti non sono leggibili. Seleziona i segni con il Lazo e premi Invia.',
          };
        }
      } catch {
        // Ignore getMarkPages failure and fall through to no_visible_ink
      }

      return {
        ok: false,
        reason: 'no_visible_ink',
        suggestLasso: true,
        userMessage:
          'Nessun tratto visibile trovato su questa pagina DOC. Disegna prima sulla pagina oppure usa il Lazo e premi Invia.',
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
  } finally {
    for (const el of elements) {
      try {
        if (typeof el.recycle === 'function') {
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
