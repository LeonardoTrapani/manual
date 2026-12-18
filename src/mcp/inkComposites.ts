// The page images an agent reads, with the tablet's strokes drawn over them in red
// (src/render/inkOverlay.ts). Each composite is made once: it is cached as an image under the digest
// of what it is made of, so a retry or a second read draws nothing again. Whatever goes wrong with
// the ink, the agent still gets the image as the tablet sent it, and a line saying why.

import { Context, Effect, Layer, Option, Result } from "effect";

import { Blobs, uploadedImage } from "../core/blobs.ts";
import type { AppError } from "../core/errors.ts";
import { attempt } from "../core/errors.ts";
import { sha256 } from "../core/ids.ts";
import { Repository, type Store } from "../core/store.ts";
import {
  compositable,
  COMPOSITE_VERSION,
  IDENTITY_PLACEMENT,
  inkPaths,
  parseInk,
  type ImageSize,
  type InkPlacement,
} from "../render/inkOverlay.ts";
import { Rasterizer } from "../render/rasterizer.ts";

/**
 * The stroke JSON stored with a note, and the size of the page its coordinates are in when that is
 * not the image's own size (a page the tablet captured at another size). None: the image's pixels.
 */
export interface InkSource {
  readonly json: string;
  readonly space: Option.Option<ImageSize>;
}

/** An image as the agent gets it. */
export interface PageImage {
  /** The PNG to send; none when its bytes are no longer stored. */
  readonly bytes: Option.Option<Uint8Array>;
  readonly mime: string;
  /** Why the image is not what the agent would expect: no ink drawn, or no image at all. */
  readonly note: Option.Option<string>;
  /** Whether Manual drew the ink over it. */
  readonly composited: boolean;
  /** Equal for two images that look the same, so that one answer sends it once. */
  readonly identity: string;
}

const placementOf = (size: ImageSize, space: Option.Option<ImageSize>): InkPlacement =>
  Option.match(
    Option.filter(space, (page) => page.width > 0 && page.height > 0),
    {
      onNone: () => IDENTITY_PLACEMENT,
      onSome: (page) => ({
        offsetX: 0,
        offsetY: 0,
        scaleX: size.width / page.width,
        scaleY: size.height / page.height,
      }),
    },
  );

const placementKey = (placement: InkPlacement) =>
  `${placement.offsetX},${placement.offsetY},${placement.scaleX},${placement.scaleY}`;

type StoredImage = NonNullable<ReturnType<Store["blobInfo"]>>;

const makeComposites = Effect.gen(function* () {
  const store = yield* Repository;
  const blobs = yield* Blobs;
  const rasterizer = yield* Rasterizer;

  /** The image as stored, with a note when it was meant to carry drawn ink. */
  const original = (
    blob: StoredImage,
    note: Option.Option<string>,
  ): Effect.Effect<PageImage, AppError> =>
    Effect.map(blobs.load(blob), (bytes) => ({
      bytes,
      mime: blob.mime,
      note: Option.isNone(bytes) ? Option.some("the image is no longer stored") : note,
      composited: false,
      identity: `image:${blob.sha256}`,
    }));

  const notDrawn = (reason: string) =>
    Option.some(
      `the ink could not be drawn (${reason}): this is the image as the tablet sent it, and its marks may not show`,
    );

  /** Draws and caches the composite under `key`; the image as stored if drawing fails. */
  const draw = (
    blob: StoredImage,
    size: { readonly width: number; readonly height: number },
    paths: string,
    key: string,
  ) =>
    Effect.gen(function* () {
      const source = yield* blobs.load(blob);

      if (Option.isNone(source)) return yield* original(blob, Option.none());

      const drawn = yield* rasterizer
        .inkCompositePng({ png: source.value, size, paths })
        .pipe(Effect.result);

      if (Result.isFailure(drawn)) {
        yield* Effect.logWarning("manual: ink composite not drawn", drawn.failure);

        return yield* original(blob, notDrawn("the renderer is unavailable; try again later"));
      }

      const bytes = drawn.success;

      // A composite that cannot be cached is still sent: only the next read draws it again.
      yield* blobs.stage(uploadedImage({ bytes, ...size })).pipe(
        Effect.flatMap((staged) => attempt(() => store.putInkComposite(key, staged))),
        Effect.scoped,
        Effect.catch((error) => Effect.logWarning("manual: ink composite not cached", error)),
      );

      return {
        bytes: Option.some(bytes),
        mime: "image/png",
        note: Option.none(),
        composited: true,
        identity: key,
      } satisfies PageImage;
    });

  /**
   * The stored image `blobId` with `ink` drawn over it; the image as stored when there is no ink.
   * None when no image has that id.
   */
  const compose = (
    blobId: string,
    ink: Option.Option<InkSource>,
  ): Effect.Effect<Option.Option<PageImage>, AppError> =>
    Effect.gen(function* () {
      const found = yield* attempt(() => Option.fromUndefinedOr(store.blobInfo(blobId)));

      if (Option.isNone(found)) return Option.none();

      const blob = found.value;

      if (Option.isNone(ink)) return yield* Effect.asSome(original(blob, Option.none()));

      const size = { width: blob.width ?? 0, height: blob.height ?? 0 };

      if (!compositable(size)) {
        const tooLarge = notDrawn(`the image is too large: ${size.width}x${size.height}`);

        return yield* Effect.asSome(original(blob, tooLarge));
      }

      const { json } = ink.value;
      const placement = placementOf(size, ink.value.space);

      const key = sha256(
        `${COMPOSITE_VERSION}\n${blob.sha256}\n${sha256(json)}\n${placementKey(placement)}`,
      );

      const cached = yield* attempt(() => Option.fromUndefinedOr(store.inkComposite(key)));

      if (Option.isSome(cached)) {
        const bytes = yield* blobs.load(cached.value);

        if (Option.isSome(bytes)) {
          return Option.some({
            bytes,
            mime: cached.value.mime,
            note: Option.none(),
            composited: true,
            identity: key,
          } satisfies PageImage);
        }
      }

      const strokes = parseInk(json);

      if (Result.isFailure(strokes)) {
        return yield* Effect.asSome(original(blob, notDrawn(strokes.failure)));
      }

      return yield* Effect.asSome(draw(blob, size, inkPaths(strokes.success, placement), key));
    });

  return { compose };
});

export class InkComposites extends Context.Service<
  InkComposites,
  {
    /**
     * The stored image `blobId` with `ink` drawn over it; the image as stored when there is no ink.
     * None when no image has that id.
     */
    readonly compose: (
      blobId: string,
      ink: Option.Option<InkSource>,
    ) => Effect.Effect<Option.Option<PageImage>, AppError>;
  }
>()("manual/mcp/inkComposites", { make: makeComposites }) {
  static readonly layer = Layer.effect(this, this.make);
}
