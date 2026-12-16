/** Shared helpers of the PDF tests: scoped runtime, PDFs made by `streamPdf`, and pixel checks. */

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Layer, type Scope, Stream } from "effect";
import { FetchHttpClient } from "effect/http";

import { streamPdf, type PdfPageSpec } from "../../../src/files/pdf.ts";
import { PdfError } from "../src/pdf.ts";
import { createBlankRgba, decodePng, encodePng } from "../src/png.ts";
import type { Rect, RgbaImage } from "../src/types.ts";

const platform = Layer.mergeAll(
  NodeServices.layer,
  NodeHttpServer.layerTest,
  FetchHttpClient.layer,
);

type TestEnv = Layer.Success<typeof platform> | Scope.Scope;

export const runTest = <A, E>(eff: Effect.Effect<A, E, TestEnv>) =>
  eff.pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise);

export function fillRectRgba(img: RgbaImage, rect: Rect, gray: number): RgbaImage {
  const left = Math.max(0, Math.min(img.width, Math.round(rect.left)));
  const top = Math.max(0, Math.min(img.height, Math.round(rect.top)));
  const right = Math.max(left, Math.min(img.width, Math.round(rect.right)));
  const bottom = Math.max(top, Math.min(img.height, Math.round(rect.bottom)));

  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const idx = (y * img.width + x) * 4;
      img.data[idx] = gray;
      img.data[idx + 1] = gray;
      img.data[idx + 2] = gray;
      img.data[idx + 3] = 255;
    }
  }

  return img;
}

export function countDarkPixelsInRect(pngBytes: Uint8Array, rect?: Rect): number {
  const img = decodePng(pngBytes);
  const left = rect === undefined ? 0 : Math.max(0, Math.round(rect.left));
  const top = rect === undefined ? 0 : Math.max(0, Math.round(rect.top));
  const right = rect === undefined ? img.width : Math.min(img.width, Math.round(rect.right));
  const bottom = rect === undefined ? img.height : Math.min(img.height, Math.round(rect.bottom));
  let dark = 0;

  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const idx = (y * img.width + x) * 4;

      if (
        (img.data[idx] ?? 255) < 64 &&
        (img.data[idx + 1] ?? 255) < 64 &&
        (img.data[idx + 2] ?? 255) < 64
      ) {
        dark += 1;
      }
    }
  }

  return dark;
}

export function buildStreamPdfBytes(
  title: string,
  pages: ReadonlyArray<PdfPageSpec>,
): Effect.Effect<Uint8Array, PdfError> {
  const readable = streamPdf(
    {
      title,
      subject: "Simulator test PDF",
      keywords: "sim-test",
      createdAtMs: 1_700_000_000_000,
    },
    new ReadableStream<PdfPageSpec>({
      start(controller) {
        for (const page of pages) {
          controller.enqueue(page);
        }

        controller.close();
      },
    }),
  );

  return Stream.fromReadableStream({
    evaluate: () => readable,
    onError: (cause) => PdfError.make({ message: String(cause) }),
  }).pipe(
    Stream.runFold(
      (): Array<Uint8Array> => [],
      (acc, chunk) => {
        acc.push(chunk);

        return acc;
      },
    ),
    Effect.map((chunks) => new Uint8Array(Buffer.concat(chunks))),
  );
}

/** Page 0 is 3:4, page 1 is landscape, page 2 has a caption. Each has its own dark block. */
export const makeThreePageTestPdf = Effect.suspend(() => {
  // Page 0: exact 3:4 Nomad page (1404x1872) with a dark square in the top-left quadrant.
  const page0 = fillRectRgba(
    createBlankRgba(1404, 1872, 255),
    { left: 120, top: 160, right: 480, bottom: 520 },
    16,
  );

  // Page 1: landscape 4:3 page (1404x1053) with a dark square in the bottom-right quadrant.
  const page1 = fillRectRgba(
    createBlankRgba(1404, 1053, 255),
    { left: 900, top: 600, right: 1260, bottom: 920 },
    16,
  );

  // Page 2: captioned page with visible Helvetica heading, text, rule, border, and embedded PNG.
  const page2Thumb = fillRectRgba(
    createBlankRgba(400, 300, 255),
    { left: 50, top: 50, right: 350, bottom: 250 },
    32,
  );

  return buildStreamPdfBytes("Whole-plan review test", [
    { kind: "image", png: encodePng(page0) },
    { kind: "image", png: encodePng(page1) },
    {
      kind: "captioned",
      png: encodePng(page2Thumb),
      heading: "Section 3: Rollout verification",
      lines: ["Ensure the rendered PDF page contains real text and vector geometry."],
    },
  ]);
});

export const readFileBytes = (filePath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    return yield* fs.stream(filePath).pipe(
      Stream.runFold(
        (): Array<Uint8Array> => [],
        (acc, chunk) => {
          acc.push(chunk);

          return acc;
        },
      ),
      Effect.map((chunks) => new Uint8Array(Buffer.concat(chunks))),
    );
  });
