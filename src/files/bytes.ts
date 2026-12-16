// Portable binary helpers for PDF and ZIP codecs: IEEE 802.3 CRC-32 and Web Streams compression.
// Uses only Web standard globals so the portable core keeps zero extra Node built-in imports.

import * as Arr from "effect/Array";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);

  for (let index = 0; index < 256; index += 1) {
    let value = index;

    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }

    table[index] = value >>> 0;
  }

  return table;
})();

/** Incremental IEEE 802.3 CRC-32 matching zlib/PNG/ZIP. Pass `previous` across chunks. */
export const crc32 = (bytes: Uint8Array, previous = 0): number => {
  let crc = (previous ^ 0xffffffff) >>> 0;

  for (let index = 0; index < bytes.byteLength; index += 1) {
    const byte = bytes[index] ?? 0;
    const entry = CRC_TABLE[(crc ^ byte) & 0xff] ?? 0;

    crc = (crc >>> 8) ^ entry;
  }

  return (crc ^ 0xffffffff) >>> 0;
};

export const concatBytes = (parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
  const total = Arr.reduce(parts, 0, (sum, part) => sum + part.byteLength);
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;

  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }

  return out;
};

export const utf8Bytes = (text: string): Uint8Array<ArrayBuffer> => {
  const encoded = new TextEncoder().encode(text);
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));

  copy.set(encoded);

  return copy;
};

export const readUint16LE = (bytes: Uint8Array, offset: number): number =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(offset, true);

export const readUint32LE = (bytes: Uint8Array, offset: number): number =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);

export const readUint32BE = (bytes: Uint8Array, offset: number): number =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, false);

export const writeUint16LE = (bytes: Uint8Array, offset: number, value: number): void => {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint16(offset, value, true);
};

export const writeUint32LE = (bytes: Uint8Array, offset: number, value: number): void => {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(
    offset,
    value >>> 0,
    true,
  );
};

export type CompressionFormat = "deflate" | "deflate-raw";

const toArrayBufferView = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));

  copy.set(bytes);

  return copy;
};

const readAllChunks = (
  reader: ReadableStreamDefaultReader<Uint8Array>,
  chunks: Array<Uint8Array>,
  maxBytes: number,
  total: number,
): Promise<Uint8Array<ArrayBuffer>> =>
  reader.read().then((next) => {
    if (next.done) return concatBytes(chunks);

    const nextTotal = total + next.value.byteLength;

    if (nextTotal > maxBytes) {
      return reader.cancel().then(() => {
        throw new Error(`Decompressed stream exceeds ${maxBytes} bytes`);
      });
    }

    chunks.push(next.value);

    return readAllChunks(reader, chunks, maxBytes, nextTotal);
  });

/** Compresses `bytes` with Web `CompressionStream` (`deflate` = zlib, `deflate-raw` = raw). */
export const compressBytes = (
  bytes: Uint8Array,
  format: CompressionFormat,
): Promise<Uint8Array<ArrayBuffer>> => {
  const stream = new CompressionStream(format);
  const writer = stream.writable.getWriter();
  const writing = writer.write(toArrayBufferView(bytes)).then(() => writer.close());
  const reading = readAllChunks(stream.readable.getReader(), [], Number.MAX_SAFE_INTEGER, 0);

  return Promise.all([writing, reading]).then(([, output]) => output);
};

/** Decompresses `bytes`, aborting immediately if output exceeds `maxBytes`. */
export const decompressBytes = (
  bytes: Uint8Array,
  format: CompressionFormat,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> => {
  const stream = new DecompressionStream(format);
  const writer = stream.writable.getWriter();
  const writing = writer.write(toArrayBufferView(bytes)).then(() => writer.close());

  return readAllChunks(stream.readable.getReader(), [], maxBytes, 0).then(
    (output) => writing.then(() => output),
    (cause) =>
      writing
        .catch(() => undefined)
        .then(() => {
          throw cause;
        }),
  );
};
