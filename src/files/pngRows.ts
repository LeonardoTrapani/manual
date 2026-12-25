// PNG pixels a row at a time, in both directions. A long section is 1404 x 9360 pixels, over 50 MB
// decoded: neither it nor a page cut from it is ever held whole (a Worker has 128 MB for everything).

import { concatBytes, crc32, utf8Bytes } from "./bytes.ts";
import { channelsOf, decodePixelRow, paeth, type ParsedPng } from "./pngCodec.ts";

const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

/** Rows handed to the compressor together: one call each would cost more than the compression. */
const ROWS_PER_WRITE = 32;

/** Opaque RGB pixels of one row. The array is used again for the next row: copy what must last. */
export type RgbRow = Uint8Array;

const onWhite = (channel: number, alpha: number): number =>
  alpha === 255 ? channel : Math.round((channel * alpha + 255 * (255 - alpha)) / 255);

/**
 * Undoes the PNG filter of `line` (its filter byte, then its samples) into `current`. One loop per
 * filter: a long section has 50 million samples, too many to choose the filter again for each.
 */
const unfilter = (line: Uint8Array, current: Uint8Array, previous: Uint8Array, bpp: number) => {
  const filter = line[0] ?? 0;
  const { length } = current;

  current.set(line.subarray(1));

  if (filter === 0) return;

  if (filter === 1) {
    for (let i = bpp; i < length; i += 1) current[i] = (current[i] ?? 0) + (current[i - bpp] ?? 0);
  } else if (filter === 2) {
    for (let i = 0; i < length; i += 1) current[i] = (current[i] ?? 0) + (previous[i] ?? 0);
  } else if (filter === 3) {
    for (let i = 0; i < length; i += 1) {
      const left = i >= bpp ? (current[i - bpp] ?? 0) : 0;

      current[i] = (current[i] ?? 0) + ((left + (previous[i] ?? 0)) >> 1);
    }
  } else if (filter === 4) {
    // The first pixel has nothing on its left, where the predictor is the sample above.
    for (let i = 0; i < bpp; i += 1) current[i] = (current[i] ?? 0) + (previous[i] ?? 0);

    for (let i = bpp; i < length; i += 1) {
      const left = current[i - bpp] ?? 0;

      current[i] = (current[i] ?? 0) + paeth(left, previous[i] ?? 0, previous[i - bpp] ?? 0);
    }
  } else throw new Error(`Invalid PNG filter ${filter}`);
};

/**
 * Decodes inflated PNG data as it arrives: `push` calls `onRow` for every row the chunk completes,
 * composited on white. Holds two rows.
 */
const rowDecoder = (png: ParsedPng, onRow: (row: RgbRow, y: number) => void) => {
  const bitsPerPixel = channelsOf(png.colorType) * png.bitDepth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const line = new Uint8Array(1 + Math.ceil((png.width * bitsPerPixel) / 8));
  const rgb = new Uint8Array(png.width * 3);
  let current = new Uint8Array(line.length - 1);
  let previous = new Uint8Array(line.length - 1);
  let filled = 0;
  let y = 0;

  const writePixel = (x: number, r: number, g: number, b: number, a: number) => {
    rgb[x * 3] = onWhite(r, a);
    rgb[x * 3 + 1] = onWhite(g, a);
    rgb[x * 3 + 2] = onWhite(b, a);
  };

  const push = (chunk: Uint8Array) => {
    let offset = 0;

    while (offset < chunk.length && y < png.height) {
      const taken = chunk.subarray(offset, offset + line.length - filled);

      line.set(taken, filled);
      filled += taken.length;
      offset += taken.length;

      if (filled === line.length) {
        unfilter(line, current, previous, bpp);
        decodePixelRow(png, current, 0, png.width, writePixel);
        onRow(rgb, y);
        [current, previous] = [previous, current];
        filled = 0;
        y += 1;
      }
    }
  };

  return {
    push,
    end: () => {
      if (y < png.height) throw new Error("Truncated PNG scanlines");
    },
  };
};

const inflated = (png: ParsedPng) => {
  if (png.interlace !== 0) throw new Error("An interlaced PNG cannot be read by rows");

  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(new Uint8Array(png.idat));
      controller.close();
    },
  }).pipeThrough(new DecompressionStream("deflate"));
};

/** Calls `onRow` for every row of the image, top down. */
export const scanRows = (
  png: ParsedPng,
  onRow: (row: RgbRow, y: number) => void,
): Promise<void> => {
  const decoder = rowDecoder(png, onRow);

  return inflated(png).pipeTo(
    new WritableStream({ write: (chunk) => decoder.push(chunk), close: () => decoder.end() }),
  );
};

const pngChunk = (type: string, data: Uint8Array) => {
  const body = concatBytes([utf8Bytes(type), data]);
  const frame = new DataView(new ArrayBuffer(8));

  frame.setUint32(0, data.byteLength);
  frame.setUint32(4, crc32(body));
  const bytes = new Uint8Array(frame.buffer);

  return concatBytes([bytes.subarray(0, 4), body, bytes.subarray(4)]);
};

export interface PageFormat {
  readonly width: number;
  readonly height: number;
  /** One grey sample per pixel instead of three: only right when every row has r = g = b. */
  readonly gray: boolean;
}

/** Writes one PNG a row at a time; `finish` pads it with white to its height. */
const pageEncoder = ({ gray, height, width }: PageFormat) => {
  const channels = gray ? 1 : 3;
  const stride = width * channels + 1;
  const previous = new Uint8Array(stride - 1);
  const deflate = new CompressionStream("deflate");
  const writer = deflate.writable.getWriter();
  const parts: Array<Uint8Array> = [];
  let batch = new Uint8Array(stride * ROWS_PER_WRITE);
  let batched = 0;
  let written = 0;

  const collected = deflate.readable.pipeTo(
    new WritableStream({ write: (chunk) => void parts.push(chunk) }),
  );

  const flush = () => {
    if (batched === 0) return Promise.resolve();

    const full = batch.subarray(0, batched * stride);

    batch = new Uint8Array(stride * ROWS_PER_WRITE);
    batched = 0;

    return writer.write(full);
  };

  /** Adds a row with the PNG "up" filter, from `sampleOf` each sample's value. */
  const add = (sampleOf: (index: number) => number): Promise<void> => {
    const start = batched * stride;

    batch[start] = 2;

    for (let i = 0; i < previous.length; i += 1) {
      const sample = sampleOf(i);

      batch[start + 1 + i] = sample - (previous[i] ?? 0);
      previous[i] = sample;
    }

    batched += 1;
    written += 1;

    return batched === ROWS_PER_WRITE ? flush() : Promise.resolve();
  };

  const white = (rows: number) =>
    Promise.all(Array.from({ length: rows }, () => add(() => 255))).then(() => undefined);

  const row = (rgb: RgbRow) => add((index) => rgb[gray ? index * 3 : index] ?? 255);

  const finish = () =>
    white(height - written)
      .then(flush)
      .then(() => writer.close())
      .then(() => collected)
      .then(() => {
        const header = new DataView(new ArrayBuffer(13));

        header.setUint32(0, width);
        header.setUint32(4, height);
        header.setUint8(8, 8);
        header.setUint8(9, gray ? 0 : 2);

        return concatBytes([
          PNG_SIGNATURE,
          pngChunk("IHDR", new Uint8Array(header.buffer)),
          pngChunk("IDAT", concatBytes(parts)),
          pngChunk("IEND", new Uint8Array(0)),
        ]);
      });

  return { white, row, finish };
};

/** Rows of the source image and where they start on their page. */
export interface PageSlice {
  readonly sourceTop: number;
  readonly sourceHeight: number;
  readonly pageTop: number;
}

/**
 * Cuts the image into one PNG per slice, in order, in a single pass. Slices go down the image and
 * may share rows; a page is made when the reader asks for it.
 */
export const slicePages = (
  png: ParsedPng,
  slices: ReadonlyArray<PageSlice>,
  format: PageFormat,
): ReadableStream<Uint8Array<ArrayBuffer>> => {
  const open = new Map<PageSlice, ReturnType<typeof pageEncoder>>();
  let pending: Array<Promise<unknown>> = [];
  let finished: Array<Promise<Uint8Array<ArrayBuffer>>> = [];

  const decoder = rowDecoder(png, (row, y) => {
    for (const slice of slices) {
      if (y === slice.sourceTop) {
        const encoder = pageEncoder(format);

        pending.push(encoder.white(slice.pageTop));
        open.set(slice, encoder);
      }

      const encoder = open.get(slice);

      if (encoder === undefined) continue;

      pending.push(encoder.row(row));

      if (y === slice.sourceTop + slice.sourceHeight - 1) {
        open.delete(slice);
        finished.push(encoder.finish());
      }
    }
  });

  return inflated(png).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array<ArrayBuffer>>({
      transform(chunk, controller) {
        decoder.push(chunk);
        const rows = pending;
        const pages = finished;

        pending = [];
        finished = [];

        return Promise.all(rows)
          .then(() => Promise.all(pages))
          .then((made) => {
            for (const page of made) controller.enqueue(page);
          });
      },
      flush: () => decoder.end(),
    }),
  );
};
