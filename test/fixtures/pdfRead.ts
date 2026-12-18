// Independent PDF reader for tests, backed by Mozilla pdfjs-dist.
// Verifies structure, UTF-16BE metadata, Unicode text extraction, lossless embedded image pixels,
// and exact rendered page bitmaps without sharing any code with src/files/pdf.ts.

import { fileURLToPath, pathToFileURL } from "node:url";
import { Effect, Option, Predicate, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";

import { decodePng } from "./pngDecode.ts";

const STANDARD_FONTS_URL = pathToFileURL(
  fileURLToPath(new URL("../../node_modules/pdfjs-dist/standard_fonts/", import.meta.url).href),
).href;

export interface ExtractedPdfImage {
  readonly width: number;
  readonly height: number;
  /** RGB or RGBA pixel data decoded by pdfjs. */
  readonly kind: number;
  readonly data: Uint8ClampedArray;
}

export interface RenderedBitmap {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

/** A piece of text and where its baseline starts, in points from the bottom left of the page. */
interface ParsedTextRun {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly size: number;
}

export interface ExtractedPdfTextItem {
  readonly str: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly hasEOL: boolean;
}

export interface ParsedPdfPage {
  readonly widthPt: number;
  readonly heightPt: number;
  readonly text: string;
  readonly runs: ReadonlyArray<ParsedTextRun>;
  readonly textItems: ReadonlyArray<ExtractedPdfTextItem>;
  readonly images: ReadonlyArray<ExtractedPdfImage>;
  readonly renderRgba: (scale: number) => Effect.Effect<RenderedBitmap>;
}

export interface ParsedPdf {
  readonly pageCount: number;
  readonly title: string;
  readonly subject: string;
  readonly keywords: string;
  readonly creator: string;
  readonly producer: string;
  readonly pages: ReadonlyArray<ParsedPdfPage>;
  readonly close: Effect.Effect<void>;
}

const InfoSchema = Schema.Struct({
  Title: Schema.optional(Schema.String),
  Subject: Schema.optional(Schema.String),
  Keywords: Schema.optional(Schema.String),
  Creator: Schema.optional(Schema.String),
  Producer: Schema.optional(Schema.String),
});

const decodeInfo = Schema.decodeUnknownOption(InfoSchema);

interface PdfJsImageObj {
  readonly width: number;
  readonly height: number;
  readonly kind?: number;
  readonly data?: Uint8ClampedArray;
}

/** The page count Mozilla pdfjs-dist reads, or none when it can not open the file. */
export const pdfJsPageCount = (bytes: Uint8Array): Effect.Effect<Option.Option<number>> =>
  Effect.gen(function* () {
    const loading = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      verbosity: pdfjs.VerbosityLevel.ERRORS,
    });

    const pages = yield* Effect.tryPromise({
      try: () => loading.promise.then((document) => document.numPages),
      catch: () => "PDF.js could not open the file",
    }).pipe(Effect.option);

    yield* Effect.promise(() => loading.destroy());

    return pages;
  });

/** Opens a PDF with Mozilla pdfjs-dist and extracts metadata, Unicode text and decoded images. */
export const readPdfIndependent = (bytes: Uint8Array): Effect.Effect<ParsedPdf> =>
  Effect.gen(function* () {
    const loading = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      standardFontDataUrl: STANDARD_FONTS_URL,
      useSystemFonts: true,
      verbosity: pdfjs.VerbosityLevel.ERRORS,
    });

    const doc = yield* Effect.promise(() => loading.promise);
    const meta = yield* Effect.promise(() => doc.getMetadata());

    const info = Option.getOrElse(decodeInfo(meta.info), () => ({
      Title: "",
      Subject: "",
      Keywords: "",
      Creator: "",
      Producer: "",
    }));

    const pageNumbers = Arr.makeBy(doc.numPages, (index) => index + 1);

    const pages = yield* Effect.forEach(
      pageNumbers,
      (pageNum) =>
        Effect.gen(function* () {
          const page = yield* Effect.promise(() => doc.getPage(pageNum));
          const viewport = page.getViewport({ scale: 1 });
          const textContent = yield* Effect.promise(() => page.getTextContent());

          const textItems: ReadonlyArray<ExtractedPdfTextItem> = Arr.filterMap(
            textContent.items,
            (item) => {
              if (!("str" in item)) return Result.failVoid;

              const round2 = (value: number) => Math.round(value * 100) / 100;

              return Result.succeed({
                str: item.str,
                x: round2(item.transform[4] ?? 0),
                y: round2(item.transform[5] ?? 0),
                width: round2(item.width),
                height: round2(item.height),
                hasEOL: item.hasEOL,
              });
            },
          );

          const text = Arr.join(
            Arr.map(textItems, (item) => `${item.str}${item.hasEOL ? "\n" : ""}`),
            "",
          );

          const runs = Arr.filterMap(textContent.items, (item) =>
            "str" in item && Str.trim(item.str) !== ""
              ? Result.succeed({
                  text: item.str,
                  x: Number(item.transform[4]),
                  y: Number(item.transform[5]),
                  width: item.width,
                  size: Number(item.transform[3]),
                })
              : Result.failVoid,
          );

          const opList = yield* Effect.promise(() => page.getOperatorList());

          const imageNames = Arr.filterMap(opList.fnArray, (fn, index) => {
            if (
              fn !== pdfjs.OPS.paintImageXObject &&
              fn !== pdfjs.OPS.paintImageMaskXObject &&
              fn !== pdfjs.OPS.paintImageXObjectRepeat
            ) {
              return Result.failVoid;
            }

            const candidate = opList.argsArray[index]?.[0];

            return Predicate.isString(candidate) ? Result.succeed(candidate) : Result.failVoid;
          });

          const rawImages = yield* Effect.forEach(
            imageNames,
            (objName) =>
              Effect.callback<PdfJsImageObj>((resume) => {
                page.objs.get(objName, (resolved: PdfJsImageObj) =>
                  resume(Effect.succeed(resolved)),
                );
              }),
            { concurrency: 1 },
          );

          const images: ReadonlyArray<ExtractedPdfImage> = Arr.filterMap(rawImages, (obj) =>
            obj.data === undefined
              ? Result.failVoid
              : Result.succeed({
                  width: obj.width,
                  height: obj.height,
                  kind: obj.kind ?? 2,
                  data: new Uint8ClampedArray(obj.data),
                }),
          );

          type RenderParams = Parameters<typeof page.render>[0];

          interface CanvasContext2d {
            getImageData(
              sx: number,
              sy: number,
              sw: number,
              sh: number,
            ): { readonly data: Uint8ClampedArray };
          }

          interface CanvasAndContext {
            readonly canvas: RenderParams["canvas"];
            readonly context: CanvasContext2d & RenderParams["canvasContext"];
          }

          interface CanvasFactory {
            create(width: number, height: number): CanvasAndContext;
            destroy(canvasAndContext: CanvasAndContext): void;
          }

          const renderRgba = (scale: number): Effect.Effect<RenderedBitmap> =>
            Effect.gen(function* () {
              const vp = page.getViewport({ scale });
              const width = Math.round(vp.width);
              const height = Math.round(vp.height);
              // SAFETY: pdfjs-dist types `doc.canvasFactory` as `object` even though NodeCanvasFactory exposes create/destroy.
              const canvasFactory = doc.canvasFactory as CanvasFactory;
              const canvasAndContext = canvasFactory.create(width, height);

              yield* Effect.promise(
                () =>
                  page.render({
                    canvasContext: canvasAndContext.context,
                    viewport: vp,
                    canvas: canvasAndContext.canvas,
                  }).promise,
              );

              const imageData = canvasAndContext.context.getImageData(0, 0, width, height);

              canvasFactory.destroy(canvasAndContext);

              return { width, height, data: new Uint8ClampedArray(imageData.data) };
            });

          return {
            widthPt: viewport.width,
            heightPt: viewport.height,
            text,
            runs,
            textItems,
            images,
            renderRgba,
          } satisfies ParsedPdfPage;
        }),
      { concurrency: 1 },
    );

    return {
      pageCount: doc.numPages,
      title: info.Title ?? "",
      subject: info.Subject ?? "",
      keywords: info.Keywords ?? "",
      creator: info.Creator ?? "",
      producer: info.Producer ?? "",
      pages,
      close: Effect.promise(() => loading.destroy()),
    } satisfies ParsedPdf;
  });

/** Converts a pdfjs decoded Image XObject to luma pixels matching `decodePng` for pixel comparison. */
export const pdfImageToLuma = (img: ExtractedPdfImage): Uint8Array => {
  const pixelCount = img.width * img.height;
  const px = new Uint8Array(pixelCount);

  if (img.data.byteLength === pixelCount * 4) {
    for (let i = 0; i < pixelCount; i += 1) {
      const o = i * 4;
      const r = img.data[o] ?? 0;
      const g = img.data[o + 1] ?? 0;
      const b = img.data[o + 2] ?? 0;
      const a = img.data[o + 3] ?? 255;
      const luma = (r * 299 + g * 587 + b * 114) / 1000;

      px[i] = Math.round((luma * a + 255 * (255 - a)) / 255);
    }

    return px;
  }

  if (img.data.byteLength === pixelCount * 3) {
    for (let i = 0; i < pixelCount; i += 1) {
      const o = i * 3;
      const r = img.data[o] ?? 0;
      const g = img.data[o + 1] ?? 0;
      const b = img.data[o + 2] ?? 0;

      px[i] = Math.round((r * 299 + g * 587 + b * 114) / 1000);
    }

    return px;
  }

  if (img.data.byteLength === pixelCount) {
    px.set(img.data);

    return px;
  }

  throw new Error(
    `Unexpected pdfjs image buffer size ${img.data.byteLength} for ${img.width}x${img.height}`,
  );
};

/** Returns max absolute luma delta (0 means bit-for-bit identical pixels) against source PNG. */
export const maxPixelDiffAgainstPng = (
  img: ExtractedPdfImage,
  sourcePng: Uint8Array,
): Option.Option<{ readonly maxDiff: number; readonly diffCount: number }> => {
  const expected = decodePng(sourcePng);

  if (img.width !== expected.width || img.height !== expected.height) return Option.none();

  const actual = pdfImageToLuma(img);
  let maxDiff = 0;
  let diffCount = 0;

  for (let i = 0; i < expected.px.byteLength; i += 1) {
    const diff = Math.abs((actual[i] ?? 0) - (expected.px[i] ?? 0));

    if (diff > 0) diffCount += 1;

    if (diff > maxDiff) maxDiff = diff;
  }

  return Option.some({ maxDiff, diffCount });
};
