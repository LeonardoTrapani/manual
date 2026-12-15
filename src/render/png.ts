import { Option } from "effect";
import * as Arr from "effect/Array";

const SIGNATURE: ReadonlyArray<number> = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** "IHDR" in ASCII. */
const IHDR: ReadonlyArray<number> = [0x49, 0x48, 0x44, 0x52];

const MAX_PIXELS = 40_000_000;

export interface PngInfo {
  readonly width: number;
  readonly height: number;
}

const startsAt = (bytes: Uint8Array, offset: number, expected: ReadonlyArray<number>) =>
  Arr.every(expected, (byte, index) => bytes[offset + index] === byte);

/** Validates the PNG signature and IHDR chunk; the dimensions, or none when it is not a PNG. */
export const pngInfo = (bytes: Uint8Array): Option.Option<PngInfo> => {
  if (bytes.byteLength < 33 || !startsAt(bytes, 0, SIGNATURE)) return Option.none();

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  if (view.getUint32(8) !== 13 || !startsAt(bytes, 12, IHDR)) return Option.none();

  const width = view.getUint32(16);
  const height = view.getUint32(20);

  if (width === 0 || height === 0 || width * height > MAX_PIXELS) return Option.none();

  return Option.some({ width, height });
};
