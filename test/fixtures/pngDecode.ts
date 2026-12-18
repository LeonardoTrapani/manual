import { inflateSync } from "node:zlib";
import * as Arr from "effect/Array";

export interface GrayImage {
  readonly width: number;
  readonly height: number;
  /** Luma per pixel (0 black .. 255 white), alpha composited on white. */
  readonly px: Uint8Array;
}

/** Minimal PNG decoder (8-bit gray/gray+alpha/RGB/RGBA, non-interlaced) for pixel assertions in tests. */
export const decodePng = (bytes: Uint8Array): GrayImage => {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat: Buffer[] = [];

  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);

      if (data[8] !== 8 || data[12] !== 0)
        throw new Error("only 8-bit non-interlaced PNGs are supported");
      colorType = data[9]!;
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    pos += 12 + len;
  }

  const channels = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[colorType];

  if (!channels) throw new Error(`unsupported color type ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const cur = new Uint8Array(stride);
  const prev = new Uint8Array(stride);
  const px = new Uint8Array(width * height);

  for (let y = 0; y < height; y++) {
    const off = y * (stride + 1);
    const filter = raw[off]!;

    for (let i = 0; i < stride; i++) {
      const x = raw[off + 1 + i]!;
      const a = i >= channels ? cur[i - channels]! : 0;
      const b = prev[i]!;
      const c = i >= channels ? prev[i - channels]! : 0;
      let v: number;

      switch (filter) {
        case 0:
          v = x;
          break;
        case 1:
          v = x + a;
          break;
        case 2:
          v = x + b;
          break;
        case 3:
          v = x + ((a + b) >> 1);
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }

        default:
          throw new Error(`bad filter ${filter}`);
      }

      cur[i] = v & 255;
    }

    for (let x = 0; x < width; x++) {
      const o = x * channels;

      const luma =
        channels >= 3 ? (cur[o]! * 299 + cur[o + 1]! * 587 + cur[o + 2]! * 114) / 1000 : cur[o]!;

      const alpha = channels === 4 ? cur[o + 3]! : channels === 2 ? cur[o + 1]! : 255;
      px[y * width + x] = Math.round((luma * alpha + 255 * (255 - alpha)) / 255);
    }

    prev.set(cur);
  }

  return { width, height, px };
};

export const isDark = (img: GrayImage, x: number, y: number) => img.px[y * img.width + x]! < 96;

/** An image as 8-bit RGBA, four bytes a pixel. */
export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

/** Samples per pixel of each PNG colour type: gray, RGB, gray and alpha, RGBA. */
const CHANNELS = new Map([
  [0, 1],
  [2, 3],
  [4, 2],
  [6, 4],
]);

const paethOf = (a: number, b: number, c: number) => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);

  if (pa <= pb && pa <= pc) return a;

  return pb <= pc ? b : c;
};

/** The filtered byte `x` unfiltered, given its left (`a`), up (`b`) and up-left (`c`) neighbours. */
const unfiltered = (filter: number, x: number, a: number, b: number, c: number) => {
  const predicted = [0, a, b, (a + b) >> 1, paethOf(a, b, c)][filter];

  if (predicted === undefined) throw new Error(`bad filter ${filter}`);

  return (x + predicted) & 255;
};

/** Minimal PNG decoder to RGBA (8-bit gray/gray+alpha/RGB/RGBA, non-interlaced), for colour checks. */
export const decodePngRgba = (bytes: Uint8Array): RgbaImage => {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const idat: Array<Buffer> = [];
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;

  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);

    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);

      if (data[8] !== 8 || data[12] !== 0) {
        throw new Error("only 8-bit non-interlaced PNGs are supported");
      }

      colorType = data[9] ?? 0;
    }

    if (type === "IDAT") idat.push(data);

    if (type === "IEND") break;

    pos += 12 + len;
  }

  const channels = CHANNELS.get(colorType);

  if (channels === undefined) throw new Error(`unsupported color type ${colorType}`);

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rows = new Uint8Array(stride * height);
  const rgba = new Uint8Array(width * height * 4);

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)] ?? 0;

    for (let i = 0; i < stride; i++) {
      const at = y * stride + i;
      const left = i >= channels ? (rows[at - channels] ?? 0) : 0;
      const up = y > 0 ? (rows[at - stride] ?? 0) : 0;
      const upLeft = i >= channels && y > 0 ? (rows[at - stride - channels] ?? 0) : 0;

      rows[at] = unfiltered(filter, raw[y * (stride + 1) + 1 + i] ?? 0, left, up, upLeft);
    }
  }

  for (let pixel = 0; pixel < width * height; pixel++) {
    const from = pixel * channels;
    const colour = channels >= 3 ? [0, 1, 2] : [0, 0, 0];
    const alpha = channels % 2 === 0 ? (rows[from + channels - 1] ?? 255) : 255;

    Arr.forEach(colour, (offset, index) => {
      rgba[pixel * 4 + index] = rows[from + offset] ?? 0;
    });
    rgba[pixel * 4 + 3] = alpha;
  }

  return { width, height, rgba };
};

/** Whether the pixel is the ink colour Manual draws strokes in (#E00000), give or take smoothing. */
export const isInkRed = (img: RgbaImage, x: number, y: number) => {
  const at = (y * img.width + x) * 4;
  const [red = 0, green = 255, blue = 255] = img.rgba.subarray(at, at + 3);

  return red >= 180 && green <= 80 && blue <= 80;
};

/** How many pixels are the ink colour. */
export const inkRedPixels = (img: RgbaImage) => {
  let count = 0;

  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) if (isInkRed(img, x, y)) count += 1;
  }

  return count;
};
