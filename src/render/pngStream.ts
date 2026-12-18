// A PNG written as its rows arrive: the renderer Worker's pages (resvg, PDFium). resvg can encode one
// too, but only from a whole page in memory.

import { crc32 } from "node:zlib";
import { Effect, Stream } from "effect";
import * as Arr from "effect/Array";

const SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

const RGBA_BYTES = 4;

const RGB_BYTES = 3;

const concat = (parts: ReadonlyArray<Uint8Array>) => {
  const whole = new Uint8Array(Arr.reduce(parts, 0, (size, part) => size + part.byteLength));

  Arr.reduce(parts, 0, (offset, part) => {
    whole.set(part, offset);

    return offset + part.byteLength;
  });

  return whole;
};

const uint32 = (value: number) => {
  const bytes = new Uint8Array(4);

  new DataView(bytes.buffer).setUint32(0, value);

  return bytes;
};

const chunk = (type: string, data: Uint8Array) => {
  const body = concat([new TextEncoder().encode(type), data]);

  return concat([uint32(data.byteLength), body, uint32(crc32(body))]);
};

/** 8 bits per channel, RGB: the page is opaque. */
const header = (width: number, height: number) =>
  chunk("IHDR", concat([uint32(width), uint32(height), Uint8Array.of(8, 2, 0, 0, 0)]));

/** Opaque RGBA pixels as PNG rows: a filter byte (none), then RGB. */
export const pngRows = (rgba: Uint8Array, width: number) => {
  const stride = RGB_BYTES * width + 1;
  const rows = new Uint8Array((rgba.byteLength / RGBA_BYTES / width) * stride);
  let target = 0;

  for (let source = 0; source < rgba.byteLength; source += RGBA_BYTES) {
    if (source % (RGBA_BYTES * width) === 0) target += 1;

    rows[target] = rgba[source] ?? 0;
    rows[target + 1] = rgba[source + 1] ?? 0;
    rows[target + 2] = rgba[source + 2] ?? 0;
    target += RGB_BYTES;
  }

  return rows;
};

/** The PNG of `rows`, compressed while they are drawn: only the compressed image is ever whole. */
export const encodePng = <E>(
  size: { readonly width: number; readonly height: number },
  rows: Stream.Stream<Uint8Array<ArrayBuffer>, E>,
  onError: (cause: unknown) => E,
) =>
  Effect.gen(function* () {
    const source = yield* Stream.toReadableStreamEffect(rows);

    const data = yield* Stream.fromReadableStream({
      evaluate: () => source.pipeThrough(new CompressionStream("deflate")),
      onError,
    }).pipe(
      Stream.map((compressed) => chunk("IDAT", compressed)),
      Stream.runCollect,
    );

    return concat([
      SIGNATURE,
      header(size.width, size.height),
      ...data,
      chunk("IEND", new Uint8Array(0)),
    ]);
  });
