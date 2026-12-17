// Dependency-free streaming ZIP writer and streaming ZIP reader.
// Writer supports both exact-header entries (flags 0x0800, used by workspace backups so streaming
// restore never has to guess boundaries) and data-descriptor entries (flags 0x0808, used when
// streaming unknown-length PDFs into document export archives).
// Reader parses a ReadableStream in a single pass with strict path validation, zip-bomb defenses
// enforced while decompressing, CRC-32 + SHA-256 verification, and full Central Directory + EOCD
// validation before closing.

import { Option } from "effect";
import * as Str from "effect/String";

import { AppError, toAppError } from "../core/errors.ts";
import { createSha256, sha256 } from "../core/ids.ts";
import {
  compressBytes,
  concatBytes,
  crc32,
  readUint16LE,
  readUint32LE,
  utf8Bytes,
  writeUint16LE,
  writeUint32LE,
} from "./bytes.ts";

const SIG_LOCAL = 0x04034b50;

const SIG_DESCRIPTOR = 0x08074b50;

const SIG_CENTRAL = 0x02014b50;

const SIG_EOCD = 0x06054b50;

const METHOD_STORE = 0;

const METHOD_DEFLATE = 8;

const FLAG_ENCRYPTED = 0x0001;

const FLAG_DESCRIPTOR = 0x0008;

const FLAG_UTF8 = 0x0800;

const MAX_UINT32 = 0xffffffff;

const CHUNK_SIZE = 64 * 1024;

const MAX_PATH_BYTES = 256;

/** Fixed DOS timestamp (2026-01-01 00:00:00 UTC) for deterministic archives. */
const DOS_TIME = 0;

const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

export type ZipWriteEntry =
  | {
      readonly path: string;
      readonly bytes: Uint8Array;
      /** Deflate text/JSON when true; store already-compressed PNG/PDF when false (default). */
      readonly compress?: boolean;
    }
  | {
      readonly path: string;
      readonly stream: ReadableStream<Uint8Array<ArrayBuffer>>;
      /** Known uncompressed size + CRC-32 avoids data descriptors (used by backup streams). */
      readonly known?: { readonly size: number; readonly crc32: number };
      readonly compress?: boolean;
    };

export interface ZipWrittenEntry {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

interface CentralRecord {
  readonly pathBytes: Uint8Array;
  readonly method: number;
  readonly flags: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u;

const DRIVE_PREFIX = /^[A-Za-z]:/u;

/** Rejects unsafe archive paths: traversal, absolute paths, backslashes, control chars, NUL. */
export const validateZipPath = (path: string): Option.Option<string> => {
  if (path.length === 0) return Option.some("Archive entry path must not be empty");

  if (utf8Bytes(path).byteLength > MAX_PATH_BYTES) {
    return Option.some(`Archive entry path exceeds ${MAX_PATH_BYTES} bytes`);
  }

  if (CONTROL_CHAR.test(path)) return Option.some("Archive path contains control characters");

  if (Str.includes("\\")(path)) {
    return Option.some(`Archive path must not contain backslashes: ${path}`);
  }

  if (Str.startsWith("/")(path) || Str.endsWith("/")(path) || DRIVE_PREFIX.test(path)) {
    return Option.some(`Archive path must be relative: ${path}`);
  }

  const segments = Str.split("/")(path);

  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return Option.some(`Archive path contains invalid segment: ${path}`);
    }
  }

  return Option.none();
};

const localHeaderBytes = (
  pathBytes: Uint8Array,
  method: number,
  flags: number,
  entryCrc: number,
  compressedSize: number,
  uncompressedSize: number,
): Uint8Array<ArrayBuffer> => {
  const header = new Uint8Array(new ArrayBuffer(30 + pathBytes.byteLength));

  writeUint32LE(header, 0, SIG_LOCAL);
  writeUint16LE(header, 4, 20);
  writeUint16LE(header, 6, flags);
  writeUint16LE(header, 8, method);
  writeUint16LE(header, 10, DOS_TIME);
  writeUint16LE(header, 12, DOS_DATE);
  writeUint32LE(header, 14, entryCrc);
  writeUint32LE(header, 18, compressedSize);
  writeUint32LE(header, 22, uncompressedSize);
  writeUint16LE(header, 26, pathBytes.byteLength);
  writeUint16LE(header, 28, 0);
  header.set(pathBytes, 30);

  return header;
};

const dataDescriptorBytes = (
  entryCrc: number,
  compressedSize: number,
  uncompressedSize: number,
): Uint8Array<ArrayBuffer> => {
  const desc = new Uint8Array(new ArrayBuffer(16));

  writeUint32LE(desc, 0, SIG_DESCRIPTOR);
  writeUint32LE(desc, 4, entryCrc);
  writeUint32LE(desc, 8, compressedSize);
  writeUint32LE(desc, 12, uncompressedSize);

  return desc;
};

const centralHeaderBytes = (record: CentralRecord): Uint8Array<ArrayBuffer> => {
  const header = new Uint8Array(new ArrayBuffer(46 + record.pathBytes.byteLength));

  writeUint32LE(header, 0, SIG_CENTRAL);
  writeUint16LE(header, 4, 20);
  writeUint16LE(header, 6, 20);
  writeUint16LE(header, 8, record.flags);
  writeUint16LE(header, 10, record.method);
  writeUint16LE(header, 12, DOS_TIME);
  writeUint16LE(header, 14, DOS_DATE);
  writeUint32LE(header, 16, record.crc32);
  writeUint32LE(header, 20, record.compressedSize);
  writeUint32LE(header, 24, record.uncompressedSize);
  writeUint16LE(header, 28, record.pathBytes.byteLength);
  writeUint16LE(header, 30, 0);
  writeUint16LE(header, 32, 0);
  writeUint16LE(header, 34, 0);
  writeUint16LE(header, 36, 0);
  writeUint32LE(header, 38, 0);
  writeUint32LE(header, 42, record.localHeaderOffset);
  header.set(record.pathBytes, 46);

  return header;
};

const eocdBytes = (count: number, cdSize: number, cdOffset: number): Uint8Array<ArrayBuffer> => {
  const eocd = new Uint8Array(new ArrayBuffer(22));

  writeUint32LE(eocd, 0, SIG_EOCD);
  writeUint16LE(eocd, 4, 0);
  writeUint16LE(eocd, 6, 0);
  writeUint16LE(eocd, 8, count);
  writeUint16LE(eocd, 10, count);
  writeUint32LE(eocd, 12, cdSize);
  writeUint32LE(eocd, 16, cdOffset);
  writeUint16LE(eocd, 20, 0);

  return eocd;
};

export interface StreamZipOptions {
  /** Optional entry appended after all regular entries (e.g. manifest with streamed PDF digests). */
  readonly trailingEntry?: (entries: ReadonlyArray<ZipWrittenEntry>) => ZipWriteEntry;
}

/**
 * Streams a ZIP archive from a ReadableStream of entries.
 * Holds only one chunk (or one entry's buffer when provided as `bytes`) in memory at a time.
 */
export const streamZip = (
  entries: ReadableStream<ZipWriteEntry>,
  options: StreamZipOptions = {},
): ReadableStream<Uint8Array<ArrayBuffer>> => {
  // Output is made only as fast as the reader takes it: every pump waits for `demand` before it
  // reads more, so a slow client never makes the archive pile up in memory. A cancelled download
  // cancels every reader still open, so nothing more is read from storage.
  let wake = () => {};

  let stop = () => {};

  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      let cancelled = false;
      const open = new Set<ReadableStreamDefaultReader<unknown>>();

      const demand = (): Promise<void> => {
        if (cancelled) return Promise.reject(new Error("ZIP download cancelled"));

        if ((controller.desiredSize ?? 0) > 0) return Promise.resolve();

        const { promise, resolve } = Promise.withResolvers<void>();

        wake = () => {
          wake = () => {};

          resolve();
        };

        return promise.then(demand);
      };

      const reading = <A>(reader: ReadableStreamDefaultReader<A>) => {
        open.add(reader);

        return reader;
      };

      stop = () => {
        cancelled = true;

        for (const reader of open) void reader.cancel().catch(() => undefined);

        wake();
      };

      let offset = 0;
      const records: Array<CentralRecord> = [];
      const written: Array<ZipWrittenEntry> = [];
      const seenPaths = new Set<string>();

      const emit = (chunk: Uint8Array) => {
        if (chunk.byteLength === 0) return;

        if (offset + chunk.byteLength > MAX_UINT32) {
          throw new Error("ZIP archive exceeds 4 GiB limit");
        }

        const copy = new Uint8Array(new ArrayBuffer(chunk.byteLength));

        copy.set(chunk);
        offset += copy.byteLength;
        controller.enqueue(copy);
      };

      const writeOne = (entry: ZipWriteEntry): Promise<void> => {
        const invalid = validateZipPath(entry.path);

        if (Option.isSome(invalid)) return Promise.reject(new Error(invalid.value));

        if (seenPaths.has(entry.path)) {
          return Promise.reject(new Error(`Duplicate ZIP entry: ${entry.path}`));
        }

        seenPaths.add(entry.path);
        const pathBytes = utf8Bytes(entry.path);
        const localHeaderOffset = offset;

        if ("bytes" in entry) {
          const raw = entry.bytes;
          const entryCrc = crc32(raw);
          const digest = sha256(raw);
          const useDeflate = entry.compress === true && raw.byteLength > 64;

          const payloadPromise: Promise<Uint8Array> = useDeflate
            ? compressBytes(raw, "deflate-raw")
            : Promise.resolve(raw);

          return payloadPromise.then((payload) => {
            const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
            const flags = FLAG_UTF8;

            emit(
              localHeaderBytes(
                pathBytes,
                method,
                flags,
                entryCrc,
                payload.byteLength,
                raw.byteLength,
              ),
            );

            for (let pos = 0; pos < payload.byteLength; pos += CHUNK_SIZE) {
              emit(payload.subarray(pos, Math.min(pos + CHUNK_SIZE, payload.byteLength)));
            }

            records.push({
              pathBytes,
              method,
              flags,
              crc32: entryCrc,
              compressedSize: payload.byteLength,
              uncompressedSize: raw.byteLength,
              localHeaderOffset,
            });
            written.push({ path: entry.path, sha256: digest, bytes: raw.byteLength });
          });
        }

        const useDescriptor = entry.known === undefined || entry.compress === true;
        const method = entry.compress === true ? METHOD_DEFLATE : METHOD_STORE;
        const flags = useDescriptor ? FLAG_UTF8 | FLAG_DESCRIPTOR : FLAG_UTF8;

        emit(
          localHeaderBytes(
            pathBytes,
            method,
            flags,
            useDescriptor ? 0 : entry.known.crc32,
            useDescriptor ? 0 : entry.known.size,
            useDescriptor ? 0 : entry.known.size,
          ),
        );

        const hash = createSha256();
        let entryCrc = 0;
        let uncompressedSize = 0;
        let compressedSize = 0;

        const finishStream = (): void => {
          if (useDescriptor) {
            emit(dataDescriptorBytes(entryCrc, compressedSize, uncompressedSize));
          } else if (
            entry.known !== undefined &&
            (entry.known.size !== uncompressedSize || entry.known.crc32 !== entryCrc)
          ) {
            throw new Error(
              `Streamed ZIP entry ${entry.path} did not match declared size or CRC-32`,
            );
          }

          records.push({
            pathBytes,
            method,
            flags,
            crc32: entryCrc,
            compressedSize,
            uncompressedSize,
            localHeaderOffset,
          });
          written.push({ path: entry.path, sha256: hash.digest("hex"), bytes: uncompressedSize });
        };

        if (method === METHOD_STORE) {
          const reader = reading(entry.stream.getReader());

          const pump = (): Promise<void> =>
            demand()
              .then(() => reader.read())
              .then((next) => {
                if (next.done) {
                  open.delete(reader);
                  finishStream();

                  return undefined;
                }

                const chunk = next.value;

                entryCrc = crc32(chunk, entryCrc);
                hash.update(chunk);
                uncompressedSize += chunk.byteLength;
                compressedSize += chunk.byteLength;
                emit(chunk);

                return pump();
              });

          return pump();
        }

        const compressor = new CompressionStream("deflate-raw");
        const writer = compressor.writable.getWriter();
        const reader = reading(entry.stream.getReader());

        const pumpIn = (): Promise<void> =>
          reader.read().then(
            (next) => {
              if (next.done) return writer.close();

              const chunk = next.value;

              entryCrc = crc32(chunk, entryCrc);
              hash.update(chunk);
              uncompressedSize += chunk.byteLength;

              return writer.write(chunk).then(pumpIn);
            },
            (cause) =>
              writer.abort(cause).then(() => {
                throw cause;
              }),
          );

        const compReader = reading(compressor.readable.getReader());

        const pumpOut = (): Promise<void> =>
          demand()
            .then(() => compReader.read())
            .then((next) => {
              if (next.done) return undefined;

              compressedSize += next.value.byteLength;
              emit(next.value);

              return pumpOut();
            });

        return Promise.all([pumpIn(), pumpOut()]).then(() => {
          open.delete(reader);
          open.delete(compReader);
          finishStream();
        });
      };

      const entryReader = reading(entries.getReader());

      const pumpEntries = (): Promise<void> =>
        demand()
          .then(() => entryReader.read())
          .then((next) => {
            if (next.done) return undefined;

            return writeOne(next.value).then(pumpEntries);
          });

      const finalize = (): Promise<void> => {
        const trailing =
          options.trailingEntry !== undefined
            ? writeOne(options.trailingEntry(written))
            : Promise.resolve();

        return trailing.then(() => {
          if (records.length > 0xffff) throw new Error("ZIP archive exceeds 65535 entry limit");

          const cdOffset = offset;

          for (const record of records) {
            emit(centralHeaderBytes(record));
          }

          const cdSize = offset - cdOffset;

          emit(eocdBytes(records.length, cdSize, cdOffset));
          controller.close();
        });
      };

      void pumpEntries()
        .then(finalize)
        .catch((cause) => {
          stop();
          controller.error(cause);
        });
    },
    pull: () => wake(),
    cancel: () => stop(),
  });
};

// ------------------------------------------------------------------ streaming reader

const zipError = (code: string, message: string, status = 400): AppError =>
  new AppError({ status, code, message });

export interface ZipReadLimits {
  readonly maxCompressedBytes: number;
  readonly maxUncompressedBytes: number;
  readonly maxEntries: number;
  /** Per-entry uncompressed byte cap (may vary by path, e.g. 10 MiB blobs vs 512 KiB ink). */
  readonly maxEntryBytes: (path: string) => number;
  /** Maximum uncompressed:compressed expansion ratio once an entry passes ratioThresholdBytes. */
  readonly maxCompressionRatio?: number;
  readonly ratioThresholdBytes?: number;
}

export interface ZipReadEntry {
  readonly path: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly sha256: string;
  readonly size: number;
  readonly crc32: number;
}

interface LocalRecord {
  readonly path: string;
  readonly method: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

/** Buffered cursor over a ReadableStream that enforces `maxBytes` as bytes arrive. */
const createByteCursor = (stream: ReadableStream<Uint8Array>, maxBytes: number) => {
  const reader = stream.getReader();
  let buffer: Uint8Array<ArrayBuffer> = new Uint8Array(new ArrayBuffer(0));
  let pos = 0;
  let totalRead = 0;
  let eof = false;

  const available = () => buffer.byteLength - pos;

  const compactIfNeeded = () => {
    if (pos === 0) return;

    if (pos === buffer.byteLength) {
      buffer = new Uint8Array(new ArrayBuffer(0));
      pos = 0;

      return;
    }

    if (pos >= 64 * 1024) {
      const rest = new Uint8Array(new ArrayBuffer(buffer.byteLength - pos));

      rest.set(buffer.subarray(pos));
      buffer = rest;
      pos = 0;
    }
  };

  const pull = (): Promise<boolean> => {
    if (eof) return Promise.resolve(false);

    return reader.read().then((next) => {
      if (next.done) {
        eof = true;

        return false;
      }

      const chunk = next.value;

      totalRead += chunk.byteLength;

      if (totalRead > maxBytes) {
        return reader
          .cancel()
          .catch(() => undefined)
          .then(() => {
            throw zipError(
              "archive_too_large",
              `Archive exceeds maximum size of ${maxBytes} bytes`,
              413,
            );
          });
      }

      if (chunk.byteLength === 0) return true;

      compactIfNeeded();
      const combined = new Uint8Array(new ArrayBuffer(available() + chunk.byteLength));

      combined.set(buffer.subarray(pos), 0);
      combined.set(chunk, available());
      buffer = combined;
      pos = 0;

      return true;
    });
  };

  const ensure = (count: number): Promise<void> => {
    if (available() >= count) return Promise.resolve();

    return pull().then((got) => {
      if (!got) throw zipError("truncated_archive", "Archive ended unexpectedly", 400);

      return ensure(count);
    });
  };

  const readExact = (count: number): Promise<Uint8Array<ArrayBuffer>> => {
    if (count === 0) return Promise.resolve(new Uint8Array(new ArrayBuffer(0)));

    return ensure(count).then(() => {
      const out = new Uint8Array(new ArrayBuffer(count));

      out.set(buffer.subarray(pos, pos + count));
      pos += count;
      compactIfNeeded();

      return out;
    });
  };

  const pipeExact = (
    count: number,
    sink: (chunk: Uint8Array<ArrayBuffer>) => Promise<void>,
  ): Promise<void> => {
    const step = (remaining: number): Promise<void> => {
      if (remaining <= 0) return Promise.resolve();

      if (available() === 0) {
        return pull().then((got) => {
          if (!got) throw zipError("truncated_archive", "Archive ended mid-entry", 400);

          return step(remaining);
        });
      }

      const take = Math.min(remaining, available());
      const slice = new Uint8Array(new ArrayBuffer(take));

      slice.set(buffer.subarray(pos, pos + take));
      pos += take;
      compactIfNeeded();

      return sink(slice).then(() => step(remaining - take));
    };

    return step(count);
  };

  const assertAtEof = (): Promise<void> => {
    if (available() > 0) {
      return Promise.reject(
        zipError("invalid_archive", "Unexpected trailing bytes after archive end", 400),
      );
    }

    if (eof) return Promise.resolve();

    return pull().then((got) => {
      if (got && available() > 0) {
        throw zipError("invalid_archive", "Unexpected trailing bytes after archive end", 400);
      }

      return got ? assertAtEof() : undefined;
    });
  };

  const consumed = () => totalRead - available();

  const cancel = () => reader.cancel().catch(() => undefined);

  return { readExact, pipeExact, assertAtEof, consumed, cancel };
};

const decodeUtf8Strict = (bytes: Uint8Array): string => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw zipError("invalid_archive", "Archive entry path is not valid UTF-8", 400);
  }
};

const inflateEntry = (
  cursor: ReturnType<typeof createByteCursor>,
  compressedSize: number,
  entryLimit: number,
  remainingTotal: number,
  maxRatio: number,
  ratioThreshold: number,
) => {
  const decompressor = new DecompressionStream("deflate-raw");
  const writer = decompressor.writable.getWriter();
  const reader = decompressor.readable.getReader();
  const hash = createSha256();
  const chunks: Array<Uint8Array> = [];
  let entryCrc = 0;
  let total = 0;
  let inputError: Option.Option<AppError> = Option.none();
  let outputError: Option.Option<AppError> = Option.none();

  const asZipError = (cause: unknown): AppError => {
    const app = toAppError(cause);

    return app.code === "internal"
      ? zipError("corrupt_archive", "Compressed archive entry is corrupt", 400)
      : app;
  };

  const pumpIn = cursor
    .pipeExact(compressedSize, (chunk) => writer.write(chunk))
    .then(() => writer.close())
    .catch((cause) => {
      if (Option.isNone(outputError)) inputError = Option.some(asZipError(cause));

      return writer.abort().catch(() => undefined);
    });

  const abortWith = (err: AppError): Promise<never> => {
    outputError = Option.some(err);

    return reader
      .cancel()
      .catch(() => undefined)
      .then(() => {
        throw err;
      });
  };

  const pumpOut = (): Promise<void> =>
    reader.read().then((next) => {
      if (next.done) return undefined;

      const chunk = next.value;

      total += chunk.byteLength;

      if (total > entryLimit) {
        return abortWith(
          zipError(
            "entry_too_large",
            `Archive entry exceeds maximum uncompressed size of ${entryLimit} bytes`,
            413,
          ),
        );
      }

      if (total > remainingTotal) {
        return abortWith(
          zipError("archive_too_large", "Archive exceeds maximum uncompressed byte limit", 413),
        );
      }

      if (total >= ratioThreshold && total / Math.max(compressedSize, 1) > maxRatio) {
        return abortWith(
          zipError("zip_bomb", "Archive entry compression ratio exceeds safety cap", 413),
        );
      }

      entryCrc = crc32(chunk, entryCrc);
      hash.update(chunk);
      chunks.push(chunk);

      return pumpOut();
    });

  return pumpOut()
    .then(() => pumpIn)
    .then(
      () => {
        if (Option.isSome(outputError)) throw outputError.value;

        if (Option.isSome(inputError)) throw inputError.value;

        return {
          bytes: concatBytes(chunks),
          sha256: hash.digest("hex"),
          crc32: entryCrc,
          size: total,
        };
      },
      (cause) =>
        pumpIn.then(() => {
          if (Option.isSome(outputError)) throw outputError.value;

          if (Option.isSome(inputError)) throw inputError.value;

          throw asZipError(cause);
        }),
    );
};

const readCentralDirectory = (
  cursor: ReturnType<typeof createByteCursor>,
  firstSig: number,
  firstCentralOffset: number,
  locals: ReadonlyArray<LocalRecord>,
): Promise<void> => {
  const cdRecords: Array<LocalRecord> = [];
  let cdEndOffset = firstCentralOffset;

  const readNextCentral = (currentSig: number): Promise<void> => {
    if (currentSig === SIG_CENTRAL) {
      return cursor.readExact(42).then((rest) => {
        const flags = readUint16LE(rest, 4);
        const method = readUint16LE(rest, 6);
        const entryCrc = readUint32LE(rest, 12);
        const compSize = readUint32LE(rest, 16);
        const uncompSize = readUint32LE(rest, 20);
        const nameLen = readUint16LE(rest, 24);
        const extraLen = readUint16LE(rest, 26);
        const commentLen = readUint16LE(rest, 28);
        const localOffset = readUint32LE(rest, 38);

        if ((flags & FLAG_ENCRYPTED) !== 0) {
          throw zipError("unsupported_archive", "Encrypted ZIP entries are not supported");
        }

        return cursor
          .readExact(nameLen)
          .then((nameBytes) => decodeUtf8Strict(nameBytes))
          .then((path) =>
            cursor
              .readExact(extraLen)
              .then(() => cursor.readExact(commentLen))
              .then(() => {
                cdRecords.push({
                  path,
                  method,
                  crc32: entryCrc,
                  compressedSize: compSize,
                  uncompressedSize: uncompSize,
                  localHeaderOffset: localOffset,
                });
                cdEndOffset = cursor.consumed();

                return cursor.readExact(4).then((sigBytes) => readUint32LE(sigBytes, 0));
              }),
          )
          .then(readNextCentral);
      });
    }

    if (currentSig !== SIG_EOCD) {
      return Promise.reject(zipError("corrupt_archive", "Missing End of Central Directory record"));
    }

    return cursor.readExact(18).then((eocdRest) => {
      const diskNum = readUint16LE(eocdRest, 0);
      const cdDisk = readUint16LE(eocdRest, 2);
      const entriesOnDisk = readUint16LE(eocdRest, 4);
      const totalEntries = readUint16LE(eocdRest, 6);
      const cdSize = readUint32LE(eocdRest, 8);
      const cdOffset = readUint32LE(eocdRest, 12);
      const commentLen = readUint16LE(eocdRest, 16);

      return cursor
        .readExact(commentLen)
        .then(() => cursor.assertAtEof())
        .then(() => {
          if (diskNum !== 0 || cdDisk !== 0) {
            throw zipError("unsupported_archive", "Multi-disk ZIP archives are not supported");
          }

          if (
            cdRecords.length !== locals.length ||
            entriesOnDisk !== locals.length ||
            totalEntries !== locals.length
          ) {
            throw zipError("corrupt_archive", "Central Directory entry count mismatch");
          }

          if (cdOffset !== firstCentralOffset || cdSize !== cdEndOffset - firstCentralOffset) {
            throw zipError("corrupt_archive", "Central Directory offset or size mismatch");
          }

          for (let i = 0; i < locals.length; i += 1) {
            const local = locals[i];
            const central = cdRecords[i];

            if (
              local === undefined ||
              central === undefined ||
              local.path !== central.path ||
              local.method !== central.method ||
              local.crc32 !== central.crc32 ||
              local.compressedSize !== central.compressedSize ||
              local.uncompressedSize !== central.uncompressedSize ||
              local.localHeaderOffset !== central.localHeaderOffset
            ) {
              throw zipError(
                "corrupt_archive",
                `Central Directory mismatch for entry ${local?.path ?? i}`,
              );
            }
          }
        });
    });
  };

  return readNextCentral(firstSig);
};

/**
 * Streams validated ZIP entries one by one with pull-based backpressure: the next entry is not
 * read until downstream consumes the current one. Central Directory and EOCD are fully verified
 * before the stream closes; any error aborts the stream.
 */
export const zipEntriesStream = (
  stream: ReadableStream<Uint8Array>,
  limits: ZipReadLimits,
): ReadableStream<ZipReadEntry> => {
  const cursor = createByteCursor(stream, limits.maxCompressedBytes);
  const maxRatio = limits.maxCompressionRatio ?? 100;
  const ratioThreshold = limits.ratioThresholdBytes ?? 1024 * 1024;
  const locals: Array<LocalRecord> = [];
  const seen = new Set<string>();
  let totalUncompressed = 0;

  return new ReadableStream<ZipReadEntry>({
    pull(controller) {
      const sigOffset = cursor.consumed();

      return cursor
        .readExact(4)
        .then((sigBytes) => {
          const sig = readUint32LE(sigBytes, 0);

          if (sig === SIG_CENTRAL || sig === SIG_EOCD) {
            return readCentralDirectory(cursor, sig, sigOffset, locals).then(() =>
              cursor.cancel().then(() => controller.close()),
            );
          }

          if (sig !== SIG_LOCAL) {
            throw zipError("invalid_archive", "Input is not a valid ZIP archive");
          }

          if (locals.length >= limits.maxEntries) {
            throw zipError(
              "too_many_entries",
              `Archive exceeds maximum of ${limits.maxEntries} entries`,
              413,
            );
          }

          return cursor.readExact(26).then((headerRest) => {
            const flags = readUint16LE(headerRest, 2);
            const method = readUint16LE(headerRest, 4);
            const declaredCrc = readUint32LE(headerRest, 10);
            const compressedSize = readUint32LE(headerRest, 14);
            const uncompressedSize = readUint32LE(headerRest, 18);
            const nameLen = readUint16LE(headerRest, 22);
            const extraLen = readUint16LE(headerRest, 24);

            if ((flags & FLAG_ENCRYPTED) !== 0) {
              throw zipError("unsupported_archive", "Encrypted ZIP entries are not supported");
            }

            if ((flags & FLAG_DESCRIPTOR) !== 0) {
              throw zipError(
                "unsupported_archive",
                "Restore archives must carry exact entry sizes in local headers",
              );
            }

            if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
              throw zipError("unsupported_archive", `Unsupported ZIP compression method ${method}`);
            }

            return cursor.readExact(nameLen).then((nameBytes) => {
              const path = decodeUtf8Strict(nameBytes);

              return cursor.readExact(extraLen).then(() => {
                const pathError = validateZipPath(path);

                if (Option.isSome(pathError)) {
                  throw zipError("invalid_archive_path", pathError.value);
                }

                if (seen.has(path)) {
                  throw zipError("duplicate_entry", `Duplicate archive entry: ${path}`);
                }

                seen.add(path);

                const entryLimit = limits.maxEntryBytes(path);

                if (uncompressedSize > entryLimit) {
                  throw zipError(
                    "entry_too_large",
                    `Entry ${path} exceeds maximum size of ${entryLimit} bytes`,
                    413,
                  );
                }

                if (totalUncompressed + uncompressedSize > limits.maxUncompressedBytes) {
                  throw zipError(
                    "archive_too_large",
                    `Archive exceeds maximum uncompressed size of ${limits.maxUncompressedBytes} bytes`,
                    413,
                  );
                }

                const readData =
                  method === METHOD_STORE
                    ? (() => {
                        if (compressedSize !== uncompressedSize) {
                          return Promise.reject(
                            zipError(
                              "corrupt_archive",
                              `Stored entry ${path} compressed/uncompressed size mismatch`,
                            ),
                          );
                        }

                        const chunks: Array<Uint8Array> = [];
                        const hash = createSha256();
                        let runningCrc = 0;

                        return cursor
                          .pipeExact(compressedSize, (chunk) => {
                            runningCrc = crc32(chunk, runningCrc);
                            hash.update(chunk);
                            chunks.push(chunk);

                            return Promise.resolve();
                          })
                          .then(() => {
                            const bytes = concatBytes(chunks);

                            return {
                              bytes,
                              sha256: hash.digest("hex"),
                              crc32: runningCrc,
                              size: bytes.byteLength,
                            };
                          });
                      })()
                    : inflateEntry(
                        cursor,
                        compressedSize,
                        entryLimit,
                        limits.maxUncompressedBytes - totalUncompressed,
                        maxRatio,
                        ratioThreshold,
                      );

                return readData.then((entry) => {
                  if (entry.size !== uncompressedSize) {
                    throw zipError("corrupt_archive", `Entry ${path} uncompressed size mismatch`);
                  }

                  if (entry.crc32 !== declaredCrc) {
                    throw zipError("corrupt_archive", `Entry ${path} CRC-32 mismatch`);
                  }

                  totalUncompressed += entry.size;
                  locals.push({
                    path,
                    method,
                    crc32: entry.crc32,
                    compressedSize,
                    uncompressedSize: entry.size,
                    localHeaderOffset: sigOffset,
                  });

                  controller.enqueue({
                    path,
                    bytes: entry.bytes,
                    sha256: entry.sha256,
                    size: entry.size,
                    crc32: entry.crc32,
                  });
                });
              });
            });
          });
        })
        .catch((cause) =>
          cursor.cancel().then(() => {
            controller.error(cause);
          }),
        );
    },
    cancel() {
      return cursor.cancel();
    },
  });
};
