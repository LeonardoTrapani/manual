const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const MAX_PIXELS = 40_000_000;

export interface PngInfo {
  readonly width: number;
  readonly height: number;
}

/** Validates the PNG signature and IHDR chunk; returns dimensions or null. */
export const pngInfo = (bytes: Uint8Array): PngInfo | null => {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (buf.length < 33 || !buf.subarray(0, 8).equals(SIGNATURE)) return null;

  if (buf.readUInt32BE(8) !== 13 || buf.toString("latin1", 12, 16) !== "IHDR") return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);

  if (width === 0 || height === 0 || width * height > MAX_PIXELS) return null;

  return { width, height };
};
