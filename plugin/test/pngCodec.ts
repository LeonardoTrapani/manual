import { deflateSync, inflateSync } from "node:zlib";

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array; // length = width * height * 4 (RGBA)
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;

  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;

    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }

  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, Buffer.from(data)]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(body), 0);

  return Buffer.concat([lenBuf, body, crcBuf]);
}

export function encodePng(img: RgbaImage): Buffer {
  const { width, height, data } = img;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);

  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter none
    raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    PNG_SIG,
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

  if (pb <= pc) return b;

  return c;
}

export function decodePng(bytes: Uint8Array): RgbaImage {
  const buf = Buffer.from(bytes);

  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error("Invalid PNG signature");
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idats: Buffer[] = [];

  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const chunkData = buf.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;

    if (type === "IHDR") {
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8]!;
      colorType = chunkData[9]!;
    } else if (type === "IDAT") {
      idats.push(chunkData);
    } else if (type === "IEND") {
      break;
    }
  }

  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2 && colorType !== 0)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
  }

  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const stride = width * bpp;
  const inflated = inflateSync(Buffer.concat(idats));
  const recon = new Uint8Array(height * stride);

  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)]!;
    const srcStart = y * (stride + 1) + 1;
    const dstStart = y * stride;

    for (let i = 0; i < stride; i++) {
      const x = inflated[srcStart + i]!;
      const a = i >= bpp ? recon[dstStart + i - bpp]! : 0;
      const b = y > 0 ? recon[dstStart - stride + i]! : 0;
      const c = y > 0 && i >= bpp ? recon[dstStart - stride + i - bpp]! : 0;
      let val = x;

      if (filter === 1) val = (x + a) & 0xff;
      else if (filter === 2) val = (x + b) & 0xff;
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (x + paeth(a, b, c)) & 0xff;
      recon[dstStart + i] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dst = (y * width + x) * 4;
      const src = y * stride + x * bpp;

      if (bpp === 4) {
        rgba[dst] = recon[src]!;
        rgba[dst + 1] = recon[src + 1]!;
        rgba[dst + 2] = recon[src + 2]!;
        rgba[dst + 3] = recon[src + 3]!;
      } else if (bpp === 3) {
        rgba[dst] = recon[src]!;
        rgba[dst + 1] = recon[src + 1]!;
        rgba[dst + 2] = recon[src + 2]!;
        rgba[dst + 3] = 255;
      } else {
        const g = recon[src]!;
        rgba[dst] = g;
        rgba[dst + 1] = g;
        rgba[dst + 2] = g;
        rgba[dst + 3] = 255;
      }
    }
  }

  return { width, height, data: rgba };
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

export function getPixel(img: RgbaImage, x: number, y: number): [number, number, number, number] {
  const idx = (y * img.width + x) * 4;

  return [img.data[idx]!, img.data[idx + 1]!, img.data[idx + 2]!, img.data[idx + 3]!];
}

export function setPixelBlend(
  img: RgbaImage,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  alpha: number,
): void {
  const ix = Math.round(x);
  const iy = Math.round(y);

  if (ix < 0 || ix >= img.width || iy < 0 || iy >= img.height) return;
  const idx = (iy * img.width + ix) * 4;
  const a = Math.max(0, Math.min(255, alpha)) / 255;
  img.data[idx] = Math.round(r * a + img.data[idx]! * (1 - a));
  img.data[idx + 1] = Math.round(g * a + img.data[idx + 1]! * (1 - a));
  img.data[idx + 2] = Math.round(b * a + img.data[idx + 2]! * (1 - a));
  img.data[idx + 3] = 255;
}

export function drawLineOnRgba(
  img: RgbaImage,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  argbColor: number,
  alpha: number,
  strokeWidth: number,
): void {
  const r = (argbColor >> 16) & 0xff;
  const g = (argbColor >> 8) & 0xff;
  const b = argbColor & 0xff;
  const radius = Math.max(1, Math.round(strokeWidth / 2));
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1) * 2;

  for (let i = 0; i <= steps; i++) {
    const cx = x0 + ((x1 - x0) * i) / steps;
    const cy = y0 + ((y1 - y0) * i) / steps;

    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        if (dx * dx + dy * dy <= radius * radius) {
          setPixelBlend(img, cx + dx, cy + dy, r, g, b, alpha);
        }
      }
    }
  }
}

/**
 * Generates a synthetic clean DOC page PNG (printed document header + rule, ZERO handwriting ink).
 */
export function makeUnmarkedDocPagePng(width = 702, height = 936): Buffer {
  const img = createBlankRgba(width, height, 255);
  // Subtle printed header bar at top (y = 30..34) so it's a realistic DOC page, keeping y >= 100 completely white.
  drawLineOnRgba(img, 40, 32, width - 40, 32, 0xff808080, 255, 2);

  return encodePng(img);
}

/**
 * Generates a synthetic handwritten sketch PNG (e.g. a wireframe or lasso arrow).
 */
export function makeSyntheticSketchPng(width = 702, height = 936): Buffer {
  const img = createBlankRgba(width, height, 255);
  drawLineOnRgba(img, 60, 80, width - 60, 80, 0xff000000, 255, 4);
  drawLineOnRgba(img, 60, 80, 60, height - 100, 0xff000000, 255, 4);
  drawLineOnRgba(img, width - 60, 80, width - 60, height - 100, 0xff000000, 255, 4);
  drawLineOnRgba(img, 60, height - 100, width - 60, height - 100, 0xff000000, 255, 4);
  drawLineOnRgba(img, 140, 260, width - 140, 260, 0xff000000, 255, 3);

  return encodePng(img);
}
