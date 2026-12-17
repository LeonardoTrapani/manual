// Independent Central-Directory ZIP reader for test verification, backed by node:zlib.
// Supports both exact-header entries (flags 0x0800) and data-descriptor entries (flags 0x0808)
// without sharing any code with src/files/zip.ts.

import { crc32, inflateRawSync } from "node:zlib";

import { sha256 } from "../../src/core/ids.ts";

export interface ParsedZipEntry {
  readonly path: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly method: number;
  readonly crc32: number;
}

export const readZipIndependent = (raw: Uint8Array): Map<string, ParsedZipEntry> => {
  const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);

  // Locate End of Central Directory (0x06054b50) from the end of the file.
  let eocdOffset = -1;

  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset < 0) throw new Error("ZIP missing End of Central Directory");

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = new Map<string, ParsedZipEntry>();
  let pos = cdOffset;

  for (let i = 0; i < entryCount; i += 1) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`Invalid Central Directory signature at ${pos}`);
    }

    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const path = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");

    pos += 46 + nameLen + extraLen + commentLen;

    if (buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid Local File Header at ${localOffset} for ${path}`);
    }

    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + compSize);
    const bytes = method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed);

    if (bytes.length !== uncompSize) {
      throw new Error(`Size mismatch for ${path}: got ${bytes.length}, expected ${uncompSize}`);
    }

    const actualCrc = crc32(bytes) >>> 0;

    if (actualCrc !== expectedCrc) {
      throw new Error(`CRC-32 mismatch for ${path}`);
    }

    entries.set(path, {
      path,
      bytes,
      sha256: sha256(bytes),
      method,
      crc32: actualCrc,
    });
  }

  if (pos !== cdOffset + cdSize) throw new Error("Central Directory size mismatch");

  return entries;
};
