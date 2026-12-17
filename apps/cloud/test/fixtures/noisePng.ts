import { crc32, deflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const uint32 = (value: number) => {
  const bytes = Buffer.alloc(4);

  bytes.writeUInt32BE(value);

  return bytes;
};

const chunk = (type: string, data: Uint8Array) => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);

  return Buffer.concat([uint32(data.byteLength), body, uint32(crc32(body))]);
};

/** Bytes that do not compress, the same every time (xorshift). */
const noise = (length: number) => {
  let state = 0x2545f491;

  return Uint8Array.from({ length }, () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;

    return state;
  });
};

/** A chunk's length, type and CRC. */
const CHUNK_OVERHEAD = 12;

/**
 * A valid PNG of exactly `size` bytes, as large as the protocol allows: a page of RGBA noise, which
 * does not compress, completed by a chunk decoders skip.
 */
export const noisePng = (size: number) => {
  const width = 1400;
  const height = 1860;
  const row = 4 * width + 1;
  const pixels = Buffer.from(noise(row * height));

  for (let y = 0; y < height; y += 1) pixels[y * row] = 0;

  const header = Buffer.concat([uint32(width), uint32(height), Buffer.from([8, 6, 0, 0, 0])]);

  const parts = [
    SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ];

  const used = Buffer.concat(parts).byteLength;
  const padding = chunk("maNl", Buffer.alloc(size - used - CHUNK_OVERHEAD));

  return new Uint8Array(Buffer.concat([...parts.slice(0, 3), padding, ...parts.slice(3)]));
};
