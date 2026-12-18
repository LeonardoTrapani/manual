// Where the bytes of stored images live. The database row of an image is always in SQLite, written
// in the same transaction as whatever refers to it; its bytes are in an object store (a Worker, whose
// SQLite refuses large values: src/cloudflare/r2Blobs.ts), or in that row (the tests' Node composition).
//
// The store stays synchronous, so bytes are staged before its transaction and read after it. A staged
// image no row refers to when its scope closes was never stored: its bytes are dropped.

import { Context, Effect, Layer, Option, type Scope } from "effect";
import * as Arr from "effect/Array";

import type { AppError } from "./errors.ts";
import { newId, sha256 } from "./ids.ts";

/** A validated image, before it is stored. */
export interface UploadedImage {
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  /** Hex digest of `bytes`: what makes a retried upload the same upload. */
  readonly sha256: string;
  /** What the bytes are, when they are not a PNG (a piece of a PDF). */
  readonly mime?: string;
}

/** What the store writes for an image: everything about it, and its bytes when they live inline. */
export interface StagedBlob {
  readonly id: string;
  readonly mime: string;
  readonly sha256: string;
  readonly width: number;
  readonly height: number;
  readonly inline: Uint8Array;
}

/** An image's row, as the store returns it. */
export interface StoredBlob {
  readonly id: string;
  readonly mime: string;
  /** The row's own copy: empty when the bytes live elsewhere. Read them with `Blobs.load`. */
  readonly inline: Uint8Array;
}

/** An image's row as SQLite returns it, its BLOB an ArrayBuffer. */
export type BlobRow = { readonly id: string; readonly mime: string; readonly inline: ArrayBuffer };

export const storedBlob = ({ id, mime, inline }: BlobRow): StoredBlob => ({
  id,
  mime,
  inline: new Uint8Array(inline),
});

const PNG = "image/png";

export const uploadedImage = (image: Omit<UploadedImage, "sha256">): UploadedImage => ({
  ...image,
  sha256: sha256(image.bytes),
});

/** An image staged with an explicit `id` and `inline` as the copy its row keeps. */
export const stagedBlobWithId = (
  id: string,
  image: UploadedImage,
  inline: Uint8Array,
): StagedBlob => ({
  id,
  mime: image.mime ?? PNG,
  sha256: image.sha256,
  width: image.width,
  height: image.height,
  inline,
});

/** An image staged with `inline` as the copy its row keeps. */
export const stagedBlob = (image: UploadedImage, inline: Uint8Array): StagedBlob =>
  stagedBlobWithId(newId("blob"), image, inline);

export class Blobs extends Context.Service<
  Blobs,
  {
    /** Makes the bytes ready for a row that the same scope commits. */
    readonly stage: (image: UploadedImage) => Effect.Effect<StagedBlob, AppError, Scope.Scope>;
    /** Stages bytes under a preserved blob id (for workspace restore); cleaned up if uncommitted. */
    readonly stageWithId: (
      id: string,
      image: UploadedImage,
    ) => Effect.Effect<StagedBlob, AppError, Scope.Scope>;
    /**
     * Of these staged ids, those whose bytes are no longer where they were staged: what a restore
     * checks before its rows commit. Bytes inline in a row are never elsewhere.
     */
    readonly missing: (
      ids: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, AppError>;
    /** The bytes of a stored image; none when they are gone. */
    readonly load: (blob: StoredBlob) => Effect.Effect<Option.Option<Uint8Array>, AppError>;
    /** Stored byte length of an external blob without loading its bytes; none for inline blobs. */
    readonly storedSize: (id: string) => Option.Option<number>;
    /**
     * How many of these answers, each given by the blobs it carries, fit in one response, counted
     * from the first. At least one, so an agent always makes progress.
     */
    readonly fitting: (answers: ReadonlyArray<ReadonlyArray<string>>) => number;
    /**
     * Image bytes one answer may carry, as sent (ink drawn over a page makes it larger than stored);
     * none when an answer has no such limit.
     */
    readonly answerBytes: Option.Option<number>;
    /** Call after deleting rows: bytes that live elsewhere are then deleted too, later. */
    readonly scheduleSweep: Effect.Effect<void, AppError>;
  }
>()("manual/core/blobs") {
  /** Bytes in the row itself: stored, or not, with the transaction that writes it. */
  static readonly inlineLayer = Layer.succeed(this, {
    stage: Effect.fn("Blobs.stage")((image: UploadedImage) =>
      Effect.sync(() => stagedBlob(image, image.bytes)),
    ),
    stageWithId: Effect.fn("Blobs.stageWithId")((id: string, image: UploadedImage) =>
      Effect.sync(() => stagedBlobWithId(id, image, image.bytes)),
    ),
    missing: () => Effect.succeed([]),
    load: Effect.fn("Blobs.load")((blob: StoredBlob) => Effect.succeedSome(blob.inline)),
    storedSize: () => Option.none(),
    fitting: Arr.length,
    answerBytes: Option.none(),
    scheduleSweep: Effect.void,
  });
}
