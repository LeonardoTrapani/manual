/** Deterministic pure-Node PNG codec, pressure-aware stroke rasterizer, crop, scale, and tiling. */

import { deflateSync, inflateSync } from "node:zlib";

import { Option } from "effect";
import * as Arr from "effect/Array";

import type { DrawableStroke, PageSize, Rect, RgbaImage, StrokePoint } from "./types.ts";

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const TILE_OVERLAP_PX = 32;

const byteAt = (buf: Uint8Array, index: number): number => buf[index] ?? 0;

function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((byteAt(buf, offset) << 24) |
      (byteAt(buf, offset + 1) << 16) |
      (byteAt(buf, offset + 2) << 8) |
      byteAt(buf, offset + 3)) >>>
    0
  );
}

function writeUint32BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

/** Matches OriginGuard.isPng: 8-byte PNG signature + IHDR chunk header, minimum 24 bytes. */
export function isPngBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 24) return false;

  for (let i = 0; i < PNG_SIG.length; i += 1) {
    if (byteAt(bytes, i) !== byteAt(PNG_SIG, i)) return false;
  }

  return (
    byteAt(bytes, 12) === 0x49 &&
    byteAt(bytes, 13) === 0x48 &&
    byteAt(bytes, 14) === 0x44 &&
    byteAt(bytes, 15) === 0x52
  );
}

/** Matches OriginGuard.readPngDimensions: returns positive IHDR dimensions or Option.none(). */
export function readPngDimensions(bytes: Uint8Array): Option.Option<PageSize> {
  if (!isPngBytes(bytes)) return Option.none();

  const width = readUint32BE(bytes, 16) | 0;
  const height = readUint32BE(bytes, 20) | 0;

  if (width <= 0 || height <= 0) return Option.none();

  return Option.some({ width, height });
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;

  for (let i = 0; i < buf.length; i += 1) {
    c ^= byteAt(buf, i);

    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ ((c & 1) !== 0 ? 0xedb88320 : 0);
    }
  }

  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  writeUint32BE(lenBuf, 0, data.length);
  const body = Buffer.concat([typeBuf, Buffer.from(data)]);
  const crcBuf = Buffer.alloc(4);
  writeUint32BE(crcBuf, 0, crc32(body));

  return Buffer.concat([lenBuf, body, crcBuf]);
}

export function encodePng(img: RgbaImage): Buffer {
  const { width, height, data } = img;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);

  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }

  const ihdr = Buffer.alloc(13);
  writeUint32BE(ihdr, 0, width);
  writeUint32BE(ihdr, 4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;

  return Buffer.concat([
    Buffer.from(PNG_SIG),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", deflateSync(raw)),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);

  if (pa <= pb && pa <= pc) return a;

  return pb <= pc ? b : c;
}

function bytesPerPixel(colorType: number): number {
  switch (colorType) {
    case 6:
      return 4;
    case 2:
      return 3;
    case 4:
      return 2;
    default:
      return 1;
  }
}

/** Undoes one row's filter in place of `recon`, with one loop per filter: a page has ten million bytes. */
function unfilterRow(params: {
  readonly filter: number;
  readonly inflated: Uint8Array;
  readonly recon: Uint8Array;
  readonly y: number;
  readonly stride: number;
  readonly bpp: number;
}): void {
  const { filter, inflated, recon, y, stride, bpp } = params;
  const srcStart = y * (stride + 1) + 1;
  const row = recon.subarray(y * stride, (y + 1) * stride);
  // The row above, zeros for the first one.
  const above = y > 0 ? recon.subarray((y - 1) * stride, y * stride) : new Uint8Array(stride);

  row.set(inflated.subarray(srcStart, srcStart + stride));

  if (filter === 1) {
    for (let i = bpp; i < stride; i += 1) row[i] = byteAt(row, i) + byteAt(row, i - bpp);
  } else if (filter === 2) {
    for (let i = 0; i < stride; i += 1) row[i] = byteAt(row, i) + byteAt(above, i);
  } else if (filter === 3) {
    for (let i = 0; i < stride; i += 1) {
      const left = i >= bpp ? byteAt(row, i - bpp) : 0;
      row[i] = byteAt(row, i) + ((left + byteAt(above, i)) >> 1);
    }
  } else if (filter === 4) {
    for (let i = 0; i < stride; i += 1) {
      const left = i >= bpp ? byteAt(row, i - bpp) : 0;
      const corner = i >= bpp ? byteAt(above, i - bpp) : 0;
      row[i] = byteAt(row, i) + paeth(left, byteAt(above, i), corner);
    }
  }
}

function expandPixel(
  recon: Uint8Array,
  src: number,
  rgba: Uint8Array,
  dst: number,
  colorType: number,
): void {
  if (colorType === 2) {
    rgba[dst] = byteAt(recon, src);
    rgba[dst + 1] = byteAt(recon, src + 1);
    rgba[dst + 2] = byteAt(recon, src + 2);
    rgba[dst + 3] = 255;

    return;
  }

  const g = byteAt(recon, src);
  rgba[dst] = g;
  rgba[dst + 1] = g;
  rgba[dst + 2] = g;
  rgba[dst + 3] = colorType === 4 ? byteAt(recon, src + 1) : 255;
}

function expandToRgba(
  recon: Uint8Array,
  width: number,
  height: number,
  colorType: number,
): Uint8Array {
  if (colorType === 6) return recon;

  const bpp = bytesPerPixel(colorType);
  const stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      expandPixel(recon, y * stride + x * bpp, rgba, (y * width + x) * 4, colorType);
    }
  }

  return rgba;
}

interface ParsedPngChunks {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly idats: ReadonlyArray<Buffer>;
}

function parsePngChunks(buf: Buffer): ParsedPngChunks {
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idats: Array<Buffer> = [];

  while (offset + 8 <= buf.length) {
    const len = readUint32BE(buf, offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const chunkData = buf.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;

    if (type === "IHDR") {
      width = readUint32BE(chunkData, 0);
      height = readUint32BE(chunkData, 4);
      bitDepth = byteAt(chunkData, 8);
      colorType = byteAt(chunkData, 9);
    } else if (type === "IDAT") {
      idats.push(chunkData);
    } else if (type === "IEND") {
      break;
    }
  }

  return { width, height, bitDepth, colorType, idats };
}

export function decodePng(bytes: Uint8Array): RgbaImage {
  if (!isPngBytes(bytes)) {
    throw new Error("Invalid PNG signature");
  }

  const { width, height, bitDepth, colorType, idats } = parsePngChunks(Buffer.from(bytes));
  const supported = colorType === 6 || colorType === 2 || colorType === 4 || colorType === 0;

  if (bitDepth !== 8 || !supported || width <= 0 || height <= 0) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
  }

  const bpp = bytesPerPixel(colorType);
  const stride = width * bpp;
  const inflated = inflateSync(Buffer.concat(idats));
  const recon = new Uint8Array(height * stride);

  for (let y = 0; y < height; y += 1) {
    const filter = byteAt(inflated, y * (stride + 1));
    unfilterRow({ filter, inflated, recon, y, stride, bpp });
  }

  return { width, height, data: expandToRgba(recon, width, height, colorType) };
}

export function createBlankRgba(width: number, height: number, fill = 255): RgbaImage {
  const data = new Uint8Array(width * height * 4);

  for (let i = 0; i < data.length; i += 4) {
    data[i] = fill;
    data[i + 1] = fill;
    data[i + 2] = fill;
    data[i + 3] = 255;
  }

  return { width, height, data };
}

export function cloneRgba(img: RgbaImage): RgbaImage {
  return { width: img.width, height: img.height, data: new Uint8Array(img.data) };
}

function blendPixel(
  img: RgbaImage,
  x: number,
  y: number,
  rgba: readonly [number, number, number, number],
): void {
  const ix = Math.round(x);
  const iy = Math.round(y);

  if (ix < 0 || ix >= img.width || iy < 0 || iy >= img.height) return;

  const idx = (iy * img.width + ix) * 4;
  const a = Math.max(0, Math.min(255, rgba[3])) / 255;
  img.data[idx] = Math.round(rgba[0] * a + byteAt(img.data, idx) * (1 - a));
  img.data[idx + 1] = Math.round(rgba[1] * a + byteAt(img.data, idx + 1) * (1 - a));
  img.data[idx + 2] = Math.round(rgba[2] * a + byteAt(img.data, idx + 2) * (1 - a));
  img.data[idx + 3] = 255;
}

interface DiscParams {
  readonly img: RgbaImage;
  readonly cx: number;
  readonly cy: number;
  readonly radius: number;
  readonly rgba: readonly [number, number, number, number];
}

function stampDisc({ img, cx, cy, radius, rgba }: DiscParams): void {
  const r = Math.max(0.75, radius);
  const bound = Math.ceil(r + 0.5);

  for (let dy = -bound; dy <= bound; dy += 1) {
    for (let dx = -bound; dx <= bound; dx += 1) {
      const dist = Math.hypot(dx, dy);

      if (dist <= r + 0.5) {
        const coverage = dist <= r - 0.5 ? 1 : Math.max(0, r + 0.5 - dist);
        blendPixel(img, cx + dx, cy + dy, [rgba[0], rgba[1], rgba[2], rgba[3] * coverage]);
      }
    }
  }
}

export interface StrokeDrawStyle {
  readonly color: number;
  readonly alpha: number;
  readonly width: number;
}

function argbRgb(argbColor: number): readonly [number, number, number] {
  return [(argbColor >> 16) & 0xff, (argbColor >> 8) & 0xff, argbColor & 0xff];
}

function pressureRadius(baseWidth: number, pressure?: number): number {
  if (pressure === undefined) return Math.max(0.75, baseWidth * 0.5);

  const clamped = Math.max(0, Math.min(1, pressure));
  const scale = baseWidth / 7;

  return Math.max(0.75, (1.1 + 3.65 * clamped) * scale);
}

/** Draws a stroke polyline with optional per-point pressure modulation. */
export function drawStrokeOnRgba(
  img: RgbaImage,
  points: ReadonlyArray<StrokePoint>,
  style: StrokeDrawStyle,
): void {
  const first = points[0];

  if (first === undefined) return;

  const [r, g, b] = argbRgb(style.color);
  const rgba: readonly [number, number, number, number] = [r, g, b, style.alpha];

  if (points.length === 1) {
    stampDisc({
      img,
      cx: first.x,
      cy: first.y,
      radius: pressureRadius(style.width, first.pressure),
      rgba,
    });

    return;
  }

  for (let i = 1; i < points.length; i += 1) {
    const p0 = points[i - 1];
    const p1 = points[i];

    if (p0 === undefined || p1 === undefined) continue;

    const r0 = pressureRadius(style.width, p0.pressure);
    const r1 = pressureRadius(style.width, p1.pressure);
    const steps = Math.max(1, Math.ceil(Math.hypot(p1.x - p0.x, p1.y - p0.y) * 1.5));

    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      stampDisc({
        img,
        cx: p0.x + (p1.x - p0.x) * t,
        cy: p0.y + (p1.y - p0.y) * t,
        radius: r0 + (r1 - r0) * t,
        rgba,
      });
    }
  }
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

/** Maps Supernote pen constants into RGBA stroke style, matching plugin/src/core/docInk.ts. */
export function mapSupernotePenStyle(
  penColor: number,
  penType: number,
  thickness: number,
): StrokeDrawStyle {
  let color = 0xff131313;

  if (penColor === 0x9d) color = 0xff4a4a4a;
  else if (penColor === 0xc9) color = 0xff9a9a9a;
  else if (penColor === 0xfe) color = 0xffffffff;

  const isMarker = penType === 11;
  const alpha = isMarker ? 110 : 255;
  const baseThickness = Number.isFinite(thickness) && thickness > 0 ? thickness : 3;
  const rawWidth = rawPenWidth(isMarker, baseThickness);
  const minWidth = isMarker ? MARKER_MIN_WIDTH : PEN_MIN_WIDTH;
  const maxWidth = isMarker ? MARKER_MAX_WIDTH : PEN_MAX_WIDTH;
  const width = Math.round(Math.max(minWidth, Math.min(maxWidth, rawWidth)) * 10) / 10;

  return { color: color | 0, alpha, width };
}

/** Bilinear resize matching Android Bitmap.createScaledBitmap(src, w, h, true). */
export function scaleRgba(src: RgbaImage, targetWidth: number, targetHeight: number): RgbaImage {
  if (src.width === targetWidth && src.height === targetHeight) return cloneRgba(src);

  const dst = new Uint8Array(targetWidth * targetHeight * 4);
  const scaleX = src.width / targetWidth;
  const scaleY = src.height / targetHeight;

  for (let y = 0; y < targetHeight; y += 1) {
    const sy = Math.min(src.height - 1, Math.max(0, (y + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(src.height - 1, y0 + 1);
    const fy = sy - y0;

    for (let x = 0; x < targetWidth; x += 1) {
      const sx = Math.min(src.width - 1, Math.max(0, (x + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(src.width - 1, x0 + 1);
      const fx = sx - x0;
      const dstIdx = (y * targetWidth + x) * 4;

      for (let ch = 0; ch < 4; ch += 1) {
        const c00 = byteAt(src.data, (y0 * src.width + x0) * 4 + ch);
        const c10 = byteAt(src.data, (y0 * src.width + x1) * 4 + ch);
        const c01 = byteAt(src.data, (y1 * src.width + x0) * 4 + ch);
        const c11 = byteAt(src.data, (y1 * src.width + x1) * 4 + ch);
        const top = c00 + (c10 - c00) * fx;
        const bot = c01 + (c11 - c01) * fx;
        dst[dstIdx + ch] = Math.round(top + (bot - top) * fy);
      }
    }
  }

  return { width: targetWidth, height: targetHeight, data: dst };
}

/** Crops an image to `rect`, clamping bounds to the source dimensions. */
export function cropRgba(src: RgbaImage, rect: Rect): RgbaImage {
  const left = Math.max(0, Math.min(src.width - 1, Math.round(rect.left)));
  const top = Math.max(0, Math.min(src.height - 1, Math.round(rect.top)));
  const right = Math.max(left + 1, Math.min(src.width, Math.round(rect.right)));
  const bottom = Math.max(top + 1, Math.min(src.height, Math.round(rect.bottom)));
  const width = right - left;
  const height = bottom - top;
  const out = createBlankRgba(width, height, 255);

  for (let row = 0; row < height; row += 1) {
    const srcStart = ((top + row) * src.width + left) * 4;
    const dstStart = row * width * 4;
    out.data.set(src.data.subarray(srcStart, srcStart + width * 4), dstStart);
  }

  return out;
}

/** Slices a tall section image into Nomad/Manta template tiles, matching ManualStorageModule. */
export function tileRgba(
  src: RgbaImage,
  targetWidth: number,
  targetHeight: number,
  overlapPx = TILE_OVERLAP_PX,
): ReadonlyArray<RgbaImage> {
  const tw = Math.round(targetWidth);
  const th = Math.round(targetHeight);
  const scaledH = Math.max(1, Math.round((src.height * tw) / Math.max(1, src.width)));
  const scaled = src.width === tw ? src : scaleRgba(src, tw, scaledH);
  const step = Math.max(1, th - overlapPx);
  const tiles: Array<RgbaImage> = [];
  let y = 0;

  while (y < scaledH || tiles.length === 0) {
    const sliceH = Math.min(th, Math.max(0, scaledH - y));
    const tile = createBlankRgba(tw, th, 255);

    for (let row = 0; row < sliceH; row += 1) {
      const srcStart = (y + row) * tw * 4;
      const dstStart = row * tw * 4;
      tile.data.set(scaled.data.subarray(srcStart, srcStart + tw * 4), dstStart);
    }

    tiles.push(tile);

    if (y + th >= scaledH) break;

    y += step;
  }

  return tiles;
}

/** Composites DOC ink strokes onto a base PNG, matching ManualStorageModule.compositeDocInkPng. */
export function compositeDocInk(
  base: RgbaImage,
  strokes: ReadonlyArray<DrawableStroke>,
  pageSize: PageSize,
): RgbaImage {
  const out = cloneRgba(base);
  const sx = out.width / pageSize.width;
  const sy = out.height / pageSize.height;
  const avgScale = (sx + sy) * 0.5;

  const minSide = Math.min(out.width, out.height);
  const maxPenWidth = Math.max(2.0, minSide * 0.0026);
  const maxMarkerWidth = Math.max(6.0, minSide * 0.012);

  for (const stroke of strokes) {
    const alpha = Math.max(0, Math.min(255, stroke.alpha));
    const maxWidth = alpha < 255 ? maxMarkerWidth : maxPenWidth;

    const style: StrokeDrawStyle = {
      // React Native getInt narrows a double to a Java int, saturating on overflow.
      color: Math.trunc(Math.max(-0x80000000, Math.min(0x7fffffff, stroke.color))),
      alpha,
      width: Math.max(1.5, Math.min(maxWidth, stroke.width * avgScale)),
    };

    for (const seg of stroke.segments) {
      const pts = Arr.map(seg, ([x, y]): StrokePoint => ({ x: x * sx, y: y * sy, pressure: 0.5 }));

      drawStrokeOnRgba(out, pts, style);
    }
  }

  return out;
}
