import { inflateSync } from "node:zlib";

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
