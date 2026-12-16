// Lossless PNG inspection and preparation for PDF Image XObjects.
// When the PNG is non-interlaced grayscale, RGB or indexed without tRNS, its concatenated IDAT
// stream goes straight into PDF /FlateDecode with /Predictor 15 (zero re-encoding). Otherwise
// (alpha channels, tRNS, Adam7 interlacing), it is decoded losslessly, split into color + /SMask
// when any pixel is non-opaque, and re-compressed with PNG Up filtering.

import { Option } from "effect";
import * as Arr from "effect/Array";

import { compressBytes, concatBytes, decompressBytes, readUint32BE } from "./bytes.ts";

const PNG_SIGNATURE: ReadonlyArray<number> = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const MAX_PIXELS = 40_000_000;

type PdfColorSpace =
  | { readonly kind: "gray" }
  | { readonly kind: "rgb" }
  | { readonly kind: "indexed"; readonly palette: Uint8Array };

export interface PdfImageData {
  readonly width: number;
  readonly height: number;
  readonly bitsPerComponent: number;
  readonly colorSpace: PdfColorSpace;
  readonly colors: number;
  readonly data: Uint8Array;
  readonly predictor: boolean;
  readonly smask: Option.Option<Uint8Array>;
  readonly direct: boolean;
}

export interface ParsedPng {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly compression: number;
  readonly filter: number;
  readonly interlace: number;
  readonly palette: Option.Option<Uint8Array>;
  readonly trns: Option.Option<Uint8Array>;
  readonly idat: Uint8Array;
}

const chunkType = (bytes: Uint8Array, offset: number): string =>
  String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );

export const parsePngChunks = (bytes: Uint8Array): ParsedPng => {
  if (bytes.byteLength < 33) throw new Error("PNG is too short");

  const validSig = Arr.every(PNG_SIGNATURE, (expected, index) => bytes[index] === expected);

  if (!validSig) throw new Error("Invalid PNG signature");

  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let compression = 0;
  let filter = 0;
  let interlace = 0;
  let sawIhdr = false;
  let sawIend = false;
  let palette: Option.Option<Uint8Array> = Option.none();
  let trns: Option.Option<Uint8Array> = Option.none();
  const idatChunks: Array<Uint8Array> = [];

  while (pos + 12 <= bytes.byteLength) {
    const length = readUint32BE(bytes, pos);
    const dataStart = pos + 8;
    const dataEnd = dataStart + length;

    if (dataEnd + 4 > bytes.byteLength) throw new Error("Truncated PNG chunk");

    const type = chunkType(bytes, pos + 4);
    const data = bytes.subarray(dataStart, dataEnd);

    if (type === "IHDR") {
      if (length !== 13) throw new Error("Invalid IHDR length");
      width = readUint32BE(data, 0);
      height = readUint32BE(data, 4);
      bitDepth = data[8] ?? 0;
      colorType = data[9] ?? 0;
      compression = data[10] ?? 0;
      filter = data[11] ?? 0;
      interlace = data[12] ?? 0;
      sawIhdr = true;
    } else if (type === "PLTE") {
      palette = Option.some(data);
    } else if (type === "tRNS") {
      trns = Option.some(data);
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }

    pos = dataEnd + 4;
  }

  if (!sawIhdr || !sawIend || idatChunks.length === 0) throw new Error("Incomplete PNG structure");

  if (width <= 0 || height <= 0 || width * height > MAX_PIXELS) {
    throw new Error("PNG dimensions out of bounds");
  }

  if (compression !== 0 || filter !== 0) throw new Error("Unsupported PNG compression or filter");

  return {
    width,
    height,
    bitDepth,
    colorType,
    compression,
    filter,
    interlace,
    palette,
    trns,
    idat: concatBytes(idatChunks),
  };
};

export const channelsOf = (colorType: number): number => {
  switch (colorType) {
    case 0:
    case 3:
      return 1;
    case 2:
      return 3;
    case 4:
      return 2;
    case 6:
      return 4;
    default:
      throw new Error(`Unsupported PNG color type ${colorType}`);
  }
};

export const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);

  if (pa <= pb && pa <= pc) return a;

  return pb <= pc ? b : c;
};

const unfilterScanlines = (
  raw: Uint8Array,
  rowBytes: number,
  rows: number,
  bpp: number,
  offset: number,
) => {
  const pixels = new Uint8Array(rows * rowBytes);
  let pos = offset;

  for (let y = 0; y < rows; y += 1) {
    if (pos >= raw.byteLength) throw new Error("Truncated PNG scanline");
    const filterType = raw[pos] ?? 0;

    pos += 1;

    if (pos + rowBytes > raw.byteLength) throw new Error("Truncated PNG scanline data");
    const rowStart = y * rowBytes;
    const prevStart = (y - 1) * rowBytes;

    for (let i = 0; i < rowBytes; i += 1) {
      const x = raw[pos + i] ?? 0;
      const a = i >= bpp ? (pixels[rowStart + i - bpp] ?? 0) : 0;
      const b = y > 0 ? (pixels[prevStart + i] ?? 0) : 0;
      const c = y > 0 && i >= bpp ? (pixels[prevStart + i - bpp] ?? 0) : 0;
      let decoded = x;

      if (filterType === 1) decoded = x + a;
      else if (filterType === 2) decoded = x + b;
      else if (filterType === 3) decoded = x + ((a + b) >> 1);
      else if (filterType === 4) decoded = x + paeth(a, b, c);
      else if (filterType !== 0) throw new Error(`Invalid PNG filter ${filterType}`);

      pixels[rowStart + i] = decoded & 0xff;
    }

    pos += rowBytes;
  }

  return { pixels, nextOffset: pos };
};

const ADAM7_PASSES: ReadonlyArray<readonly [number, number, number, number]> = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

const readSampleBits = (
  row: Uint8Array,
  rowOffset: number,
  pixelIndex: number,
  bitDepth: number,
): number => {
  if (bitDepth === 8) return row[rowOffset + pixelIndex] ?? 0;

  if (bitDepth === 16) return row[rowOffset + pixelIndex * 2] ?? 0;

  const pixelsPerByte = 8 / bitDepth;
  const byte = row[rowOffset + Math.floor(pixelIndex / pixelsPerByte)] ?? 0;
  const shift = 8 - bitDepth * ((pixelIndex % pixelsPerByte) + 1);
  const mask = (1 << bitDepth) - 1;

  return (byte >>> shift) & mask;
};

const scaleSampleTo8 = (value: number, bitDepth: number): number => {
  if (bitDepth === 8 || bitDepth === 16) return value;
  const max = (1 << bitDepth) - 1;

  return Math.round((value * 255) / max);
};

interface DecodedRgba {
  readonly color: Uint8Array;
  readonly alpha: Uint8Array;
  readonly channels: 1 | 3;
  readonly hasTransparency: boolean;
}

export const decodePixelRow = (
  parsed: ParsedPng,
  src: Uint8Array,
  srcRowOffset: number,
  pixelCount: number,
  writePixel: (index: number, r: number, g: number, b: number, a: number) => void,
): void => {
  const { bitDepth, colorType, palette, trns } = parsed;
  const pal = Option.getOrUndefined(palette);
  const trnsBytes = Option.getOrUndefined(trns);
  const bytesPerSample = bitDepth === 16 ? 2 : 1;

  for (let x = 0; x < pixelCount; x += 1) {
    if (colorType === 0) {
      const sample = readSampleBits(src, srcRowOffset, x, bitDepth);
      const v = scaleSampleTo8(sample, bitDepth);

      const transparent =
        trnsBytes !== undefined &&
        trnsBytes.byteLength >= 2 &&
        (bitDepth === 16
          ? (src[srcRowOffset + x * 2] ?? 0) === (trnsBytes[0] ?? 0) &&
            (src[srcRowOffset + x * 2 + 1] ?? 0) === (trnsBytes[1] ?? 0)
          : sample === (trnsBytes[1] ?? 0));

      writePixel(x, v, v, v, transparent ? 0 : 255);
    } else if (colorType === 2) {
      const base = srcRowOffset + x * 3 * bytesPerSample;
      const r = src[base] ?? 0;
      const g = src[base + bytesPerSample] ?? 0;
      const b = src[base + bytesPerSample * 2] ?? 0;

      const transparent =
        trnsBytes !== undefined &&
        trnsBytes.byteLength >= 6 &&
        r === (trnsBytes[bytesPerSample === 2 ? 0 : 1] ?? -1) &&
        g === (trnsBytes[bytesPerSample === 2 ? 2 : 3] ?? -1) &&
        b === (trnsBytes[bytesPerSample === 2 ? 4 : 5] ?? -1);

      writePixel(x, r, g, b, transparent ? 0 : 255);
    } else if (colorType === 3) {
      const idx = readSampleBits(src, srcRowOffset, x, bitDepth);
      const r = pal?.[idx * 3] ?? 0;
      const g = pal?.[idx * 3 + 1] ?? 0;
      const b = pal?.[idx * 3 + 2] ?? 0;

      const a =
        trnsBytes !== undefined && idx < trnsBytes.byteLength ? (trnsBytes[idx] ?? 255) : 255;

      writePixel(x, r, g, b, a);
    } else if (colorType === 4) {
      const base = srcRowOffset + x * 2 * bytesPerSample;
      const v = src[base] ?? 0;
      const a = src[base + bytesPerSample] ?? 255;

      writePixel(x, v, v, v, a);
    } else if (colorType === 6) {
      const base = srcRowOffset + x * 4 * bytesPerSample;
      const r = src[base] ?? 0;
      const g = src[base + bytesPerSample] ?? 0;
      const b = src[base + bytesPerSample * 2] ?? 0;
      const a = src[base + bytesPerSample * 3] ?? 255;

      writePixel(x, r, g, b, a);
    }
  }
};

const decodeToColorAndAlpha = (parsed: ParsedPng, raw: Uint8Array): DecodedRgba => {
  const { width, height, bitDepth, colorType, interlace } = parsed;
  const channels: 1 | 3 = colorType === 0 || colorType === 4 ? 1 : 3;
  const color = new Uint8Array(width * height * channels);
  const alpha = new Uint8Array(width * height);
  let hasTransparency = false;

  const setPixel = (px: number, py: number, r: number, g: number, b: number, a: number) => {
    const pos = py * width + px;

    if (channels === 1) {
      color[pos] = r;
    } else {
      const o = pos * 3;

      color[o] = r;
      color[o + 1] = g;
      color[o + 2] = b;
    }

    alpha[pos] = a;

    if (a < 255) hasTransparency = true;
  };

  const srcChannels = channelsOf(colorType);
  const bpp = Math.max(1, Math.ceil((srcChannels * bitDepth) / 8));

  if (interlace === 0) {
    const rowBytes = Math.ceil((width * srcChannels * bitDepth) / 8);
    const { pixels } = unfilterScanlines(raw, rowBytes, height, bpp, 0);

    for (let y = 0; y < height; y += 1) {
      decodePixelRow(parsed, pixels, y * rowBytes, width, (x, r, g, b, a) =>
        setPixel(x, y, r, g, b, a),
      );
    }
  } else if (interlace === 1) {
    let offset = 0;

    for (const [startX, startY, stepX, stepY] of ADAM7_PASSES) {
      const passW = Math.ceil((width - startX) / stepX);
      const passH = Math.ceil((height - startY) / stepY);

      if (passW <= 0 || passH <= 0) continue;

      const rowBytes = Math.ceil((passW * srcChannels * bitDepth) / 8);
      const pass = unfilterScanlines(raw, rowBytes, passH, bpp, offset);

      offset = pass.nextOffset;

      for (let py = 0; py < passH; py += 1) {
        const dstY = startY + py * stepY;

        decodePixelRow(parsed, pass.pixels, py * rowBytes, passW, (px, r, g, b, a) =>
          setPixel(startX + px * stepX, dstY, r, g, b, a),
        );
      }
    }
  } else {
    throw new Error(`Unsupported PNG interlace method ${interlace}`);
  }

  return { color, alpha, channels, hasTransparency };
};

/** Encodes 8-bit raw rows with PNG Up filter (type 2) for tight Flate /Predictor 15 compression. */
const encodeUpFiltered = (pixels: Uint8Array, width: number, height: number, channels: number) => {
  const rowBytes = width * channels;
  const out = new Uint8Array(height * (rowBytes + 1));

  for (let y = 0; y < height; y += 1) {
    const dst = y * (rowBytes + 1);
    const src = y * rowBytes;

    out[dst] = y === 0 ? 0 : 2;

    if (y === 0) {
      out.set(pixels.subarray(0, rowBytes), dst + 1);
    } else {
      const prev = (y - 1) * rowBytes;

      for (let i = 0; i < rowBytes; i += 1) {
        out[dst + 1 + i] = ((pixels[src + i] ?? 0) - (pixels[prev + i] ?? 0)) & 0xff;
      }
    }
  }

  return out;
};

const directPdfImage = (parsed: ParsedPng): Option.Option<PdfImageData> => {
  const directDepth =
    parsed.bitDepth === 1 ||
    parsed.bitDepth === 2 ||
    parsed.bitDepth === 4 ||
    parsed.bitDepth === 8;

  if (parsed.interlace !== 0 || !directDepth || Option.isSome(parsed.trns)) {
    return Option.none();
  }

  if (parsed.colorType === 0) {
    return Option.some({
      width: parsed.width,
      height: parsed.height,
      bitsPerComponent: parsed.bitDepth,
      colorSpace: { kind: "gray" },
      colors: 1,
      data: parsed.idat,
      predictor: true,
      smask: Option.none(),
      direct: true,
    });
  }

  if (parsed.colorType === 2) {
    return Option.some({
      width: parsed.width,
      height: parsed.height,
      bitsPerComponent: parsed.bitDepth,
      colorSpace: { kind: "rgb" },
      colors: 3,
      data: parsed.idat,
      predictor: true,
      smask: Option.none(),
      direct: true,
    });
  }

  if (parsed.colorType === 3 && Option.isSome(parsed.palette)) {
    const pal = parsed.palette.value;

    if (pal.byteLength >= 3 && pal.byteLength % 3 === 0 && pal.byteLength <= 768) {
      return Option.some({
        width: parsed.width,
        height: parsed.height,
        bitsPerComponent: parsed.bitDepth,
        colorSpace: { kind: "indexed", palette: pal },
        colors: 1,
        data: parsed.idat,
        predictor: true,
        smask: Option.none(),
        direct: true,
      });
    }
  }

  return Option.none();
};

/**
 * Prepares a PNG for lossless embedding in a PDF Image XObject.
 * Uses direct IDAT pass-through (/FlateDecode + /Predictor 15) when the PNG allows it;
 * otherwise decodes and re-encodes losslessly (splitting alpha into /SMask when needed).
 */
export const preparePngForPdf = (bytes: Uint8Array): Promise<PdfImageData> => {
  const parsed = parsePngChunks(bytes);
  const direct = directPdfImage(parsed);

  if (Option.isSome(direct)) return Promise.resolve(direct.value);

  const maxRawBytes = parsed.width * parsed.height * 8 + parsed.height * 2 + 1024;

  return decompressBytes(parsed.idat, "deflate", maxRawBytes).then((raw) => {
    const decoded = decodeToColorAndAlpha(parsed, raw);

    const filteredColor = encodeUpFiltered(
      decoded.color,
      parsed.width,
      parsed.height,
      decoded.channels,
    );

    const colorPromise = compressBytes(filteredColor, "deflate");

    const smaskPromise: Promise<Option.Option<Uint8Array>> = decoded.hasTransparency
      ? compressBytes(
          encodeUpFiltered(decoded.alpha, parsed.width, parsed.height, 1),
          "deflate",
        ).then((compressed) => Option.some(compressed))
      : Promise.resolve(Option.none());

    return Promise.all([colorPromise, smaskPromise]).then(([compressedColor, smask]) => ({
      width: parsed.width,
      height: parsed.height,
      bitsPerComponent: 8,
      colorSpace: decoded.channels === 1 ? { kind: "gray" } : { kind: "rgb" },
      colors: decoded.channels,
      data: compressedColor,
      predictor: true,
      smask,
      direct: false,
    }));
  });
};

const decodedLuminance = (
  decoded: ReturnType<typeof decodeToColorAndAlpha>,
  pixelIndex: number,
): number => {
  const raw =
    decoded.channels === 1
      ? (decoded.color[pixelIndex] ?? 255)
      : ((decoded.color[pixelIndex * 3] ?? 255) +
          (decoded.color[pixelIndex * 3 + 1] ?? 255) +
          (decoded.color[pixelIndex * 3 + 2] ?? 255)) /
        3;

  if (!decoded.hasTransparency) return raw;

  const alpha = (decoded.alpha[pixelIndex] ?? 255) / 255;

  return raw * alpha + 255 * (1 - alpha);
};

const decodePngPixels = (bytes: Uint8Array) => {
  const parsed = parsePngChunks(bytes);
  const maxRawBytes = parsed.width * parsed.height * 8 + parsed.height * 2 + 1024;

  return decompressBytes(parsed.idat, "deflate", maxRawBytes).then((raw) => ({
    width: parsed.width,
    height: parsed.height,
    pixels: decodeToColorAndAlpha(parsed, raw),
  }));
};

/**
 * Verifies that a full-page capture (`capturePng`) actually contains the rendered section's dark
 * printed pixels (`basePng`) underneath, rather than being a blank ink-only canvas or a different
 * page. Samples every second pixel and requires >= 85% of dark base pixels to stay dark within
 * a 1-pixel radius in the capture.
 */
export const pngContainsBaseContent = (
  basePng: Uint8Array,
  capturePng: Uint8Array,
): Promise<boolean> =>
  Promise.all([decodePngPixels(basePng), decodePngPixels(capturePng)])
    .then(([base, capture]) => {
      if (capture.width !== base.width || capture.height < base.height) return false;

      let darkBase = 0;
      let darkMatched = 0;

      for (let y = 0; y < base.height; y += 2) {
        for (let x = 0; x < base.width; x += 2) {
          if (decodedLuminance(base.pixels, y * base.width + x) >= 128) continue;

          darkBase += 1;
          let matched = false;

          for (let dy = -1; dy <= 1 && !matched; dy += 1) {
            const cy = y + dy;

            if (cy < 0 || cy >= capture.height) continue;

            for (let dx = -1; dx <= 1 && !matched; dx += 1) {
              const cx = x + dx;

              if (cx < 0 || cx >= capture.width) continue;

              if (decodedLuminance(capture.pixels, cy * capture.width + cx) < 200) {
                matched = true;
              }
            }
          }

          if (matched) darkMatched += 1;
        }
      }

      return darkBase === 0 || darkMatched / darkBase >= 0.85;
    })
    .catch(() => false);
