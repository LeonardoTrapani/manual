// The page images an agent reads: the page with thin red strokes drawn over it for placement, and
// a cropped high-resolution black-on-white handwriting detail drawn from the strokes alone
// (src/render/inkOverlay.ts). Each image is made once and cached under the digest of what it is
// made of, so a retry or a second read draws nothing again. Whatever goes wrong with the ink, the
// agent still gets the image as the tablet sent it, and a line saying why.

import { Context, Effect, Layer, Option, Result } from "effect";

import { Blobs, uploadedImage } from "../core/blobs.ts";
import type { AppError } from "../core/errors.ts";
import { attempt } from "../core/errors.ts";
import { sha256 } from "../core/ids.ts";
import { Repository, type Store } from "../core/store.ts";
import {
  compositable,
  COMPOSITE_VERSION,
  DETAIL_VERSION,
  IDENTITY_PLACEMENT,
  inkDetailLayout,
  inkPaths,
  parseInk,
  type ImageSize,
  type InkPlacement,
  type InkRefusal,
  type InkStroke,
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

/** The context page image, and its optional black-on-white handwriting detail. */
interface ComposedImages {
  readonly page: PageImage;
  readonly detail: Option.Option<PageImage>;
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

type ParsedStrokes = Result.Result<ReadonlyArray<InkStroke>, InkRefusal>;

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

  const loadCached = (key: string): Effect.Effect<Option.Option<PageImage>, AppError> =>
    Effect.gen(function* () {
      const cached = yield* attempt(() => Option.fromUndefinedOr(store.inkComposite(key)));

      if (Option.isNone(cached)) return Option.none();

      const bytes = yield* blobs.load(cached.value);

      if (Option.isNone(bytes)) return Option.none();

      return Option.some({
        bytes,
        mime: cached.value.mime,
        note: Option.none(),
        composited: true,
        identity: key,
      } satisfies PageImage);
    });

  const cacheDrawing = (key: string, bytes: Uint8Array, size: ImageSize, label: string) =>
    blobs.stage(uploadedImage({ bytes, ...size })).pipe(
      Effect.flatMap((staged) => attempt(() => store.putInkComposite(key, staged))),
      Effect.scoped,
      // A drawing that cannot be cached is still sent: only the next read draws it again.
      Effect.catch((error) => Effect.logWarning(`manual: ${label} not cached`, error)),
    );

  /** Draws and caches the context composite under `key`; the image as stored if drawing fails. */
  const drawComposite = (
    blob: StoredImage,
    size: ImageSize,
    paths: string,
    key: string,
  ): Effect.Effect<PageImage, AppError> =>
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

      yield* cacheDrawing(key, bytes, size, "ink composite");

      return {
        bytes: Option.some(bytes),
        mime: "image/png",
        note: Option.none(),
        composited: true,
        identity: key,
      } satisfies PageImage;
    });

  /** Draws and caches the black-on-white handwriting detail under `key`; none if drawing fails. */
  const drawDetail = (
    strokes: ParsedStrokes,
    placement: InkPlacement,
    size: ImageSize,
    key: string,
  ): Effect.Effect<Option.Option<PageImage>, AppError> =>
    Effect.gen(function* () {
      if (Result.isFailure(strokes)) return Option.none();

      const pageSize =
        size.width > 0 && size.height > 0 ? Option.some(size) : Option.none<ImageSize>();

      const layout = inkDetailLayout(strokes.success, placement, pageSize);

      if (Option.isNone(layout)) return Option.none();

      const drawn = yield* rasterizer.inkDetailPng(layout.value).pipe(Effect.result);

      if (Result.isFailure(drawn)) {
        yield* Effect.logWarning("manual: ink detail not drawn", drawn.failure);

        return Option.none();
      }

      const bytes = drawn.success;

      yield* cacheDrawing(key, bytes, layout.value.size, "ink detail");

      return Option.some({
        bytes: Option.some(bytes),
        mime: "image/png",
        note: Option.none(),
        composited: true,
        identity: key,
      } satisfies PageImage);
    });

  /**
   * The stored image `blobId` with `ink` drawn over it, plus its black-on-white handwriting detail;
   * the image as stored alone when there is no ink. None when no image has that id.
   */
  const compose = (
    blobId: string,
    ink: Option.Option<InkSource>,
  ): Effect.Effect<Option.Option<ComposedImages>, AppError> =>
    Effect.gen(function* () {
      const found = yield* attempt(() => Option.fromUndefinedOr(store.blobInfo(blobId)));

      if (Option.isNone(found)) return Option.none();

      const blob = found.value;

      if (Option.isNone(ink)) {
        const page = yield* original(blob, Option.none());

        return Option.some({ page, detail: Option.none() });
      }

      const size: ImageSize = { width: blob.width ?? 0, height: blob.height ?? 0 };
      const { json } = ink.value;
      const placement = placementOf(size, ink.value.space);
      const inkDigest = sha256(json);
      const placed = placementKey(placement);

      const compositeKey = sha256(`${COMPOSITE_VERSION}\n${blob.sha256}\n${inkDigest}\n${placed}`);

      const detailKey = sha256(
        `${DETAIL_VERSION}\n${inkDigest}\n${placed}\n${size.width}x${size.height}`,
      );

      const canComposite = compositable(size);
      const cachedPage = canComposite ? yield* loadCached(compositeKey) : Option.none<PageImage>();
      const cachedDetail = yield* loadCached(detailKey);

      if (Option.isSome(cachedPage) && Option.isSome(cachedDetail)) {
        return Option.some({ page: cachedPage.value, detail: cachedDetail });
      }

      const strokes = parseInk(json);

      const resolvePage = () => {
        if (!canComposite) {
          return original(blob, notDrawn(`the image is too large: ${size.width}x${size.height}`));
        }

        if (Option.isSome(cachedPage)) return Effect.succeed(cachedPage.value);

        if (Result.isFailure(strokes)) return original(blob, notDrawn(strokes.failure));

        return drawComposite(blob, size, inkPaths(strokes.success, placement, size), compositeKey);
      };

      const page = yield* resolvePage();

      // If the page's stored bytes are gone, omit detail so we do not send a stray crop alone.
      const detail = Option.isNone(page.bytes)
        ? Option.none<PageImage>()
        : Option.isSome(cachedDetail)
          ? cachedDetail
          : yield* drawDetail(strokes, placement, size, detailKey);

      return Option.some({ page, detail });
    });

  return { compose };
});

export class InkComposites extends Context.Service<
  InkComposites,
  {
    /**
     * The stored image `blobId` with `ink` drawn over it, plus its black-on-white handwriting
     * detail; the image as stored alone when there is no ink. None when no image has that id.
     */
    readonly compose: (
      blobId: string,
      ink: Option.Option<InkSource>,
    ) => Effect.Effect<Option.Option<ComposedImages>, AppError>;
  }
>()("manual/mcp/inkComposites", { make: makeComposites }) {
  static readonly layer = Layer.effect(this, this.make);
}
