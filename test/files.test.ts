import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { crc32, deflateRawSync, deflateSync } from "node:zlib";
import { NodeServices } from "@effect/platform-node";
import { Resvg } from "@resvg/resvg-js";
import { Clock, Effect, Layer, Option, Schema, type Scope, Stream } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess } from "effect/process";
import * as Str from "effect/String";

import { Database } from "../src/core/db.ts";
import { canonicalJson, sha256 } from "../src/core/ids.ts";
import {
  HOSTED_RESTORE_UPLOAD_BYTES,
  WorkspaceBackup,
  isWorkspaceEmpty,
} from "../src/files/backup.ts";
import { canOverlayLasso } from "../src/files/export.ts";
import { NOMAD_HEIGHT_PT, NOMAD_WIDTH_PT, streamPdf, type PdfPageSpec } from "../src/files/pdf.ts";
import { preparePngForPdf } from "../src/files/pngCodec.ts";
import {
  streamZip,
  validateZipPath,
  zipEntriesStream,
  type ZipWriteEntry,
} from "../src/files/zip.ts";
import { figureTotalAtBottom } from "./fixtures/locusScenario.ts";
import { layoutSection } from "../src/render/render.ts";
import { maxPixelDiffAgainstPng, readPdfIndependent } from "./fixtures/pdfRead.ts";
import { Canvas, locusWireframePng, moveTotalUpArrowPng } from "./fixtures/synth.ts";
import { credentials, inWorker, rpc, send, upload, workerHost } from "./fixtures/worker.ts";
import { readZipIndependent } from "./fixtures/zipRead.ts";
import { deviceGet, mcp, sendPrompt, startHarness, tool } from "./helpers.ts";

const UNICODE_ENGLISH_SECTION = {
  id: "budget",
  title: "Café résumé & naïve façade",
  body: "The café résumé lists a naïve façade repair for 5 € — Zürich to Montréal, déjà vu.",
};

const runTest = <A, E>(program: Effect.Effect<A, E, HttpClient.HttpClient | Scope.Scope>) =>
  program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.runPromise);

const collectStream = (stream: ReadableStream<Uint8Array>): Effect.Effect<Buffer> =>
  Effect.promise(() => {
    const chunks: Array<Uint8Array> = [];
    const reader = stream.getReader();

    const pump = (): Promise<Buffer> =>
      reader.read().then((next) => {
        if (next.done) return Buffer.concat(chunks);

        chunks.push(next.value);

        return pump();
      });

    return pump();
  });

const streamFromArray = <T>(items: ReadonlyArray<T>): ReadableStream<T> => {
  let index = 0;

  return new ReadableStream<T>({
    pull(controller) {
      const item = items[index];

      if (item === undefined) {
        controller.close();

        return;
      }

      index += 1;
      controller.enqueue(item);
    },
  });
};

const bytesToStream = (bytes: Uint8Array, chunkSize = 4096): ReadableStream<Uint8Array> => {
  let offset = 0;

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();

        return;
      }

      const end = Math.min(offset + chunkSize, bytes.byteLength);

      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
};

const pngChunk = (type: string, data: Buffer): Buffer => {
  const len = Buffer.alloc(4);

  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);

  crc.writeUInt32BE(crc32(body) >>> 0, 0);

  return Buffer.concat([len, body, crc]);
};

const makePng = (
  width: number,
  height: number,
  colorType: 0 | 2 | 3 | 4 | 6,
  rawScanlines: Buffer,
  palette?: Buffer,
): Buffer => {
  const ihdr = Buffer.alloc(13);

  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;

  const chunks: Array<Buffer> = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
  ];

  if (palette !== undefined) chunks.push(pngChunk("PLTE", palette));
  chunks.push(pngChunk("IDAT", deflateSync(rawScanlines)));
  chunks.push(pngChunk("IEND", Buffer.alloc(0)));

  return Buffer.concat(chunks);
};

/** Transparent RGBA lasso PNG: opaque black diagonal strokes on alpha=0 background. */
const makeTransparentLassoPng = (width: number, height: number): Buffer => {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);

  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;

    for (let x = 0; x < width; x += 1) {
      const onStroke = Math.abs(x * height - y * width) <= Math.max(width, height) * 3;
      const off = y * stride + 1 + x * 4;

      raw[off] = 0;
      raw[off + 1] = 0;
      raw[off + 2] = 0;
      raw[off + 3] = onStroke ? 255 : 0;
    }
  }

  return makePng(width, height, 6, raw);
};

/** Direct 8-bit RGB PNG (colorType 2, matching the cloud renderer's output). */
const makeRgbPng = (width: number, height: number): Buffer => {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);

  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;

    for (let x = 0; x < width; x += 1) {
      const off = y * stride + 1 + x * 3;
      const dark = (x + y) % 17 < 4;

      raw[off] = dark ? 20 : 255;
      raw[off + 1] = dark ? 20 : 255;
      raw[off + 2] = dark ? 20 : 255;
    }
  }

  return makePng(width, height, 2, raw);
};

/** Builds a raw ZIP with custom local-header / compressed bytes (for bomb/corruption tests). */
const buildRawSingleEntryZip = (
  path: string,
  method: number,
  compressed: Uint8Array,
  uncompressedSize: number,
  entryCrc: number,
): Buffer => {
  const name = Buffer.from(path, "utf8");
  const local = Buffer.alloc(30 + name.length);

  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(entryCrc >>> 0, 14);
  local.writeUInt32LE(compressed.byteLength, 18);
  local.writeUInt32LE(uncompressedSize, 22);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);

  const cdOffset = local.length + compressed.byteLength;
  const cd = Buffer.alloc(46 + name.length);

  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0x0800, 8);
  cd.writeUInt16LE(method, 10);
  cd.writeUInt32LE(entryCrc >>> 0, 16);
  cd.writeUInt32LE(compressed.byteLength, 20);
  cd.writeUInt32LE(uncompressedSize, 24);
  cd.writeUInt16LE(name.length, 28);
  cd.writeUInt32LE(0, 42);
  name.copy(cd, 46);

  const eocd = Buffer.alloc(22);

  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([local, Buffer.from(compressed), cd, eocd]);
};

const httpGet = (url: string) =>
  Effect.gen(function* () {
    const res = yield* HttpClient.execute(HttpClientRequest.get(url));
    const buf = yield* res.arrayBuffer;

    return { status: res.status, headers: res.headers, bytes: new Uint8Array(buf) };
  });

const httpPutZip = (url: string, body: Uint8Array) =>
  Effect.gen(function* () {
    const req = HttpClientRequest.bodyUint8Array(
      HttpClientRequest.put(url),
      body,
      "application/zip",
    );

    const res = yield* HttpClient.execute(req);
    const buf = yield* res.arrayBuffer;

    return { status: res.status, headers: res.headers, bytes: new Uint8Array(buf) };
  });

const httpPostForm = (url: string, token: string, form: FormData) =>
  Effect.gen(function* () {
    const req = HttpClientRequest.bodyFormData(
      HttpClientRequest.bearerToken(HttpClientRequest.post(url), token),
      form,
    );

    const res = yield* HttpClient.execute(req);
    const text = yield* res.text;

    return { status: res.status, text };
  });

const ArchiveManifestSchema = Schema.Struct({
  format: Schema.String,
  version: Schema.Int,
  entries: Schema.Array(
    Schema.Struct({ path: Schema.String, sha256: Schema.String, bytes: Schema.Int }),
  ),
});

const PromptRespSchema = Schema.Struct({ prompt: Schema.Struct({ id: Schema.String }) });

const BackupLinkSchema = Schema.Struct({
  restoreUploadLimitBytes: Schema.Int,
  exceedsRestoreUploadLimit: Schema.Boolean,
  restoreWarning: Schema.optionalKey(Schema.String),
  file: Schema.Struct({ url: Schema.String }),
});

const RpcTextResultSchema = Schema.Struct({
  result: Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.String })) }),
});

const LargeReportSchema = Schema.Struct({
  ok: Schema.Boolean,
  blobCount: Schema.Int,
  totalBlobBytes: Schema.Int,
  streamedZipBytes: Schema.Int,
  peakHeapBytes: Schema.Int,
  peakArrayBufferBytes: Schema.Int,
  pausedReads: Schema.Int,
  pausedArrayBufferBytes: Schema.Int,
  readsAfterCancel: Schema.Int,
  backupReads: Schema.Int,
});

const FIXED_EPOCH_MS = 1_797_422_400_000;

describe("PDF writer and PNG codec", () => {
  it("embeds grayscale and RGB PNGs directly (Predictor 15) and RGBA losslessly with pixel-exact match in pdfjs", () =>
    runTest(
      Effect.gen(function* () {
        const grayPng = locusWireframePng();
        const rgbPng = makeRgbPng(320, 240);

        const layout = layoutSection(
          {
            docTitle: "Café résumé & naïve façade",
            documentId: "doc_pdfcheck",
            revision: 3,
            section: UNICODE_ENGLISH_SECTION,
            annotationImage: () => null,
          },
          "DejaVu Sans Mono, monospace",
        );

        const rgbaSectionPng = new Resvg(layout.svg, { font: { loadSystemFonts: true } })
          .render()
          .asPng();

        const transparentLasso = makeTransparentLassoPng(120, 80);

        const grayPrepared = yield* Effect.promise(() => preparePngForPdf(grayPng));
        const rgbPrepared = yield* Effect.promise(() => preparePngForPdf(rgbPng));
        const rgbaPrepared = yield* Effect.promise(() => preparePngForPdf(rgbaSectionPng));
        const lassoPrepared = yield* Effect.promise(() => preparePngForPdf(transparentLasso));

        assert.equal(grayPrepared.direct, true, "8-bit grayscale uses direct IDAT pass-through");
        assert.equal(rgbPrepared.direct, true, "8-bit RGB uses direct IDAT pass-through");
        assert.equal(rgbaPrepared.direct, false, "RGBA is re-encoded without interleaved alpha");
        assert.ok(Option.isNone(rgbaPrepared.smask), "opaque resvg RGBA drops redundant SMask");
        assert.ok(
          Option.isSome(lassoPrepared.smask),
          "transparent lasso preserves alpha via SMask",
        );

        const pages: ReadonlyArray<PdfPageSpec> = [
          { kind: "image", png: rgbaSectionPng, textRuns: layout.textRuns },
          { kind: "image", png: grayPng },
          { kind: "image", png: rgbPng },
        ];

        const pdfWithText = yield* collectStream(
          streamPdf(
            {
              title: "Café résumé & naïve façade · 5 €",
              subject: "Revision 3",
              keywords: "documentId=doc_pdfcheck, revision=3, variant=clean",
              createdAtMs: FIXED_EPOCH_MS,
            },
            streamFromArray(pages),
          ),
        );

        const pdfWithoutText = yield* collectStream(
          streamPdf(
            {
              title: "Café résumé & naïve façade · 5 €",
              subject: "Revision 3",
              keywords: "documentId=doc_pdfcheck, revision=3, variant=clean",
              createdAtMs: FIXED_EPOCH_MS,
            },
            streamFromArray([{ kind: "image", png: rgbaSectionPng }]),
          ),
        );

        const parsed = yield* Effect.acquireRelease(
          readPdfIndependent(pdfWithText),
          (pdf) => pdf.close,
        );

        const parsedNoText = yield* Effect.acquireRelease(
          readPdfIndependent(pdfWithoutText),
          (pdf) => pdf.close,
        );

        assert.equal(parsed.pageCount, 3);
        assert.equal(parsed.title, "Café résumé & naïve façade · 5 €");
        assert.equal(parsed.subject, "Revision 3");
        assert.equal(parsed.creator, "Manual");

        const page1 = Option.getOrThrow(Arr.get(parsed.pages, 0));
        const page2 = Option.getOrThrow(Arr.get(parsed.pages, 1));
        const page3 = Option.getOrThrow(Arr.get(parsed.pages, 2));

        assert.ok(Math.abs(page1.widthPt - NOMAD_WIDTH_PT) < 0.05);
        assert.ok(Math.abs(page2.widthPt - NOMAD_WIDTH_PT) < 0.05);
        assert.ok(Math.abs(page2.heightPt - NOMAD_HEIGHT_PT) < 0.05);

        assert.ok(Str.includes("Café résumé & naïve façade")(page1.text));
        assert.ok(Str.includes("naïve façade repair for 5 €")(page1.text));
        assert.ok(Str.includes("doc_pdfcheck · rev 3 · budget")(page1.text));

        for (const glyph of ["é", "ï", "ç", "ü", "à", "—", "€"]) {
          assert.ok(Str.includes(glyph)(page1.text), `expected extracted text to contain ${glyph}`);
        }

        const img1 = Option.getOrThrow(Arr.get(page1.images, 0));
        const img2 = Option.getOrThrow(Arr.get(page2.images, 0));
        const img3 = Option.getOrThrow(Arr.get(page3.images, 0));

        assert.deepEqual(
          Option.getOrThrow(maxPixelDiffAgainstPng(img1, rgbaSectionPng)),
          { maxDiff: 0, diffCount: 0 },
          "page 1 RGBA section PNG is lossless",
        );
        assert.deepEqual(
          Option.getOrThrow(maxPixelDiffAgainstPng(img2, grayPng)),
          { maxDiff: 0, diffCount: 0 },
          "page 2 grayscale PNG is lossless",
        );
        assert.deepEqual(
          Option.getOrThrow(maxPixelDiffAgainstPng(img3, rgbPng)),
          { maxDiff: 0, diffCount: 0 },
          "page 3 RGB PNG is lossless",
        );

        const renderedWith = yield* page1.renderRgba(1);
        const noTextPage1 = Option.getOrThrow(Arr.get(parsedNoText.pages, 0));
        const renderedWithout = yield* noTextPage1.renderRgba(1);

        assert.equal(renderedWith.width, renderedWithout.width);
        assert.equal(renderedWith.height, renderedWithout.height);
        assert.deepEqual(
          Buffer.from(renderedWith.data),
          Buffer.from(renderedWithout.data),
          "invisible text layer must change zero visible pixels",
        );
      }),
    ));

  it("proves lasso coordinate space strictly and refuses any ambiguous placement", () => {
    const section = { width: 1404, height: 1200 };
    const lasso = { width: 400, height: 300 };

    assert.equal(
      canOverlayLasso(
        {
          page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
          rect: { x: 100, y: 200, width: 400, height: 300 },
          text: null,
        },
        lasso,
        section,
      ),
      true,
      "page 0 Nomad NOTE with matching width and in-bounds rect provably aligns",
    );

    assert.equal(
      canOverlayLasso(
        {
          page: { fileKind: "NOTE", page: 1, width: 1404, height: 1872 },
          rect: { x: 100, y: 200, width: 400, height: 300 },
          text: null,
        },
        lasso,
        section,
      ),
      false,
      "page > 0 cannot prove tile offset",
    );

    assert.equal(
      canOverlayLasso(
        {
          page: { fileKind: "NOTE", page: 0, width: 1920, height: 2560 },
          rect: { x: 100, y: 200, width: 400, height: 300 },
          text: null,
        },
        lasso,
        section,
      ),
      false,
      "different device width (Manta) does not match 1:1",
    );

    assert.equal(
      canOverlayLasso(
        {
          page: { fileKind: "DOC", page: 0, width: 1404, height: 1200 },
          rect: { x: 100, y: 200, width: 400, height: 300 },
          text: null,
        },
        lasso,
        section,
      ),
      false,
      "DOC pages cannot prove template coordinate space",
    );

    assert.equal(
      canOverlayLasso(
        {
          page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
          rect: { x: 100, y: 1000, width: 400, height: 300 },
          text: null,
        },
        lasso,
        section,
      ),
      false,
      "rect extending past section height is rejected",
    );
  });
});

describe("Streaming ZIP writer and reader", () => {
  it("round-trips stored, deflated and streamed entries and rejects unsafe paths", () =>
    runTest(
      Effect.gen(function* () {
        assert.ok(validateZipPath("../escape.txt").pipe(Option.isSome));
        assert.ok(validateZipPath("/etc/passwd").pipe(Option.isSome));
        assert.ok(validateZipPath("a\\b.txt").pipe(Option.isSome));
        assert.ok(validateZipPath("a/./b.txt").pipe(Option.isSome));
        assert.ok(validateZipPath("C:foo.txt").pipe(Option.isSome));
        assert.ok(validateZipPath("blobs/blob_123.png").pipe(Option.isNone));

        const png = locusWireframePng();
        const rawInk = '{"coordSpace": "android_px",   "strokes": [ [1,2], [3,4] ]}';

        const entries: ReadonlyArray<ZipWriteEntry> = [
          { path: "ink/ann_1.json", bytes: Buffer.from(rawInk, "utf8"), compress: true },
          { path: "blobs/blob_1.png", bytes: png, compress: false },
        ];

        const zipBytes = yield* collectStream(streamZip(streamFromArray(entries)));
        const independent = readZipIndependent(zipBytes);

        assert.equal(independent.size, 2);
        assert.equal(independent.get("ink/ann_1.json")?.bytes.toString("utf8"), rawInk);
        assert.deepEqual(independent.get("blobs/blob_1.png")?.bytes, png);

        const streamed = yield* Effect.promise(() => {
          const out = new Map<string, { readonly bytes: Uint8Array; readonly sha256: string }>();

          const reader = zipEntriesStream(bytesToStream(zipBytes, 128), {
            maxCompressedBytes: 1024 * 1024,
            maxUncompressedBytes: 1024 * 1024,
            maxEntries: 10,
            maxEntryBytes: () => 1024 * 1024,
          }).getReader();

          const pump = (): Promise<typeof out> =>
            reader.read().then((next) => {
              if (next.done) return out;

              out.set(next.value.path, { bytes: next.value.bytes, sha256: next.value.sha256 });

              return pump();
            });

          return pump();
        });

        assert.equal(streamed.size, 2);
        assert.equal(streamed.get("ink/ann_1.json")?.sha256, sha256(rawInk));

        const blobEntry = streamed.get("blobs/blob_1.png");

        assert.ok(blobEntry !== undefined);
        assert.deepEqual(Buffer.from(blobEntry.bytes), png);
      }),
    ));

  it("defends against zip bombs, truncated streams and corrupted CRCs", () =>
    runTest(
      Effect.gen(function* () {
        const zeros = Buffer.alloc(2 * 1024 * 1024);
        const bombCompressed = deflateRawSync(zeros);

        const bombZip = buildRawSingleEntryZip(
          "data/sessions.ndjson",
          8,
          bombCompressed,
          zeros.length,
          crc32(zeros) >>> 0,
        );

        const readAll = (bytes: Uint8Array, maxUncomp = 10 * 1024 * 1024): Promise<void> => {
          const reader = zipEntriesStream(bytesToStream(bytes, 512), {
            maxCompressedBytes: 1024 * 1024,
            maxUncompressedBytes: maxUncomp,
            maxEntries: 20,
            maxEntryBytes: () => 10 * 1024 * 1024,
            maxCompressionRatio: 100,
            ratioThresholdBytes: 512 * 1024,
          }).getReader();

          const pump = (): Promise<void> =>
            reader.read().then((next) => (next.done ? undefined : pump()));

          return pump();
        };

        yield* Effect.promise(() => assert.rejects(() => readAll(bombZip), { code: "zip_bomb" }));

        const valid = yield* collectStream(
          streamZip(
            streamFromArray([
              { path: "a.txt", bytes: Buffer.from("hello world"), compress: false },
            ]),
          ),
        );

        yield* Effect.promise(() =>
          assert.rejects(() => readAll(valid.subarray(0, valid.length - 10)), {
            code: "truncated_archive",
          }),
        );

        const corrupted = Buffer.from(valid);

        corrupted[36] = (corrupted[36] ?? 0) ^ 0xff;
        yield* Effect.promise(() =>
          assert.rejects(() => readAll(corrupted), { code: "corrupt_archive" }),
        );
      }),
    ));
});

describe("Local Manual export, backup, restore and link security", () => {
  it("exports clean + annotated PDFs and document archive, checks headers, and restores into a fresh local Manual byte for byte", () =>
    runTest(
      Effect.gen(function* () {
        const src = yield* Effect.acquireRelease(
          Effect.promise(() => startHarness({ host: "none" })),
          (h) => Effect.promise(() => h.close()),
        );

        const dst = yield* Effect.acquireRelease(
          Effect.promise(() => startHarness({ host: "none" })),
          (h) => Effect.promise(() => h.close()),
        );

        const blankPng = locusWireframePng();

        const rawInk1 =
          '{"z": 1,  "coordSpace": "android_px",  "note": "keep exact spacing & key order", "strokes": [[[10.0, 20], [30, 40]]]}';

        const sent1 = yield* Effect.promise(() =>
          sendPrompt(
            src,
            {
              clientId: "local-page-0001",
              kind: "page",
              target: { pageKey: "pk_local_1", projectKey: "locus" },
              page: { fileKind: "NOTE", page: 0, width: 702, height: 936 },
            },
            blankPng,
          ),
        );

        assert.equal(sent1.status, 202);
        const sessionId = String(sent1.body.prompt.sessionId);
        const prompt1Id = String(sent1.body.prompt.id);

        const pub = yield* Effect.promise(() =>
          tool(src, "manual_publish", {
            sessionId,
            title: "Café Budget Plan",
            sections: [
              UNICODE_ENGLISH_SECTION,
              {
                id: "layout",
                title: "Screen layout",
                body: "Move the total to the top.",
                figure: figureTotalAtBottom,
              },
              {
                id: "untouched",
                title: "Untouched section",
                body: "This section stays clean in the annotated PDF.",
              },
            ],
            resolves: [prompt1Id],
          }),
        );

        const docId = String(pub.data.documentId);

        const v1BudgetResp = yield* Effect.promise(() =>
          deviceGet(src, `/v1/device/documents/${docId}/revisions/1/sections/budget.png`),
        );

        const v1LayoutResp = yield* Effect.promise(() =>
          deviceGet(src, `/v1/device/documents/${docId}/revisions/1/sections/layout.png`),
        );

        const v1UntouchedResp = yield* Effect.promise(() =>
          deviceGet(src, `/v1/device/documents/${docId}/revisions/1/sections/untouched.png`),
        );

        // SAFETY: section PNG endpoints return raw Uint8Array bytes for image/png responses.
        const v1BudgetPng = v1BudgetResp.body as Uint8Array;
        // SAFETY: section PNG endpoints return raw Uint8Array bytes for image/png responses.
        const v1LayoutPng = v1LayoutResp.body as Uint8Array;
        // SAFETY: section PNG endpoints return raw Uint8Array bytes for image/png responses.
        const v1UntouchedPng = v1UntouchedResp.body as Uint8Array;

        // A full-page capture that does NOT include the section underneath: annotated PDF must
        // preserve the full clean section page AND include this capture as a captioned page.
        const annotatedFullPage = new Canvas(1404, 1872);

        annotatedFullPage.rect(100, 100, 300, 200, 4);
        annotatedFullPage.arrow(200, 400, 200, 120, 4);
        const fullPagePng = annotatedFullPage.png();

        const formInk = new FormData();

        formInk.set(
          "meta",
          canonicalJson({
            clientId: "local-full-0002",
            kind: "page",
            target: { pageKey: "pk_doc_g", documentId: docId, revision: 1, sectionId: "budget" },
            page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
          }),
        );
        formInk.set("image", new Blob([fullPagePng], { type: "image/png" }), "page.png");
        formInk.set("ink", rawInk1);

        const fullNoteRaw = yield* httpPostForm(
          `${src.url}/v1/device/prompts`,
          src.deviceToken,
          formInk,
        );

        const fullNoteParsed = yield* Schema.decodeEffect(Schema.fromJsonString(PromptRespSchema))(
          fullNoteRaw.text,
        );

        const fullNoteId = fullNoteParsed.prompt.id;

        const alignedLassoPng = makeTransparentLassoPng(300, 200);

        yield* Effect.promise(() =>
          sendPrompt(
            src,
            {
              clientId: "local-lasso-0003",
              kind: "lasso",
              target: { pageKey: "pk_doc_l0", documentId: docId, revision: 1, sectionId: "layout" },
              page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
              rect: { x: 120, y: 140, width: 300, height: 200 },
            },
            alignedLassoPng,
          ),
        );

        const unalignedLassoPng = moveTotalUpArrowPng();

        yield* Effect.promise(() =>
          sendPrompt(
            src,
            {
              clientId: "local-lasso-0004",
              kind: "lasso",
              target: { pageKey: "pk_doc_l1", documentId: docId, revision: 1, sectionId: "layout" },
              page: { fileKind: "NOTE", page: 1, width: 1404, height: 1872 },
              rect: { x: 100, y: 200, width: 400, height: 520 },
              text: "Move total up",
            },
            unalignedLassoPng,
          ),
        );

        const upd = yield* Effect.promise(() =>
          tool(src, "manual_update", {
            documentId: docId,
            baseRevision: 1,
            sections: [
              UNICODE_ENGLISH_SECTION,
              { id: "layout", title: "Layout v2", body: "Total moved to the top." },
              { id: "untouched", title: "Untouched section", body: "Unchanged." },
            ],
            resolves: [fullNoteId],
            note: "Applied pen edits",
          }),
        );

        assert.equal(upd.data.revision, 2);

        const v2LayoutResp = yield* Effect.promise(() =>
          deviceGet(src, `/v1/device/documents/${docId}/revisions/2/sections/layout.png`),
        );

        // SAFETY: section PNG endpoints return raw Uint8Array bytes for image/png responses.
        const v2LayoutPng = v2LayoutResp.body as Uint8Array;

        const expPdf = yield* Effect.promise(() =>
          tool(src, "manual_export", {
            documentId: docId,
            revision: 1,
            format: "pdf",
          }),
        );

        assert.equal(expPdf.data.format, "pdf");
        assert.equal(expPdf.data.revision, 1);
        assert.equal(expPdf.data.sections, 3);
        assert.equal(expPdf.data.notesOnRevision, 3);

        const cleanResp = yield* httpGet(String(expPdf.data.files.clean.url));

        assert.equal(cleanResp.status, 200);
        assert.equal(cleanResp.headers["content-type"], "application/pdf");
        assert.match(cleanResp.headers["content-disposition"] ?? "", /^attachment; filename="/u);
        assert.equal(cleanResp.headers["cache-control"], "no-store");
        assert.equal(cleanResp.headers["referrer-policy"], "no-referrer");
        assert.equal(cleanResp.headers["x-content-type-options"], "nosniff");

        const annotResp = yield* httpGet(String(expPdf.data.files.annotated.url));

        assert.equal(annotResp.status, 200);

        const cleanPdf = yield* Effect.acquireRelease(
          readPdfIndependent(cleanResp.bytes),
          (pdf) => pdf.close,
        );

        const annotPdf = yield* Effect.acquireRelease(
          readPdfIndependent(annotResp.bytes),
          (pdf) => pdf.close,
        );

        assert.equal(cleanPdf.pageCount, 3);
        assert.equal(cleanPdf.title, "Café Budget Plan");
        assert.equal(cleanPdf.subject, "Revision 1");

        const cp0 = Option.getOrThrow(Arr.get(cleanPdf.pages, 0));
        const cp1 = Option.getOrThrow(Arr.get(cleanPdf.pages, 1));
        const cp2 = Option.getOrThrow(Arr.get(cleanPdf.pages, 2));

        assert.ok(Str.includes("naïve façade repair for 5 €")(cp0.text));
        assert.ok(Str.includes("Locus")(cp1.text));
        assert.ok(Str.includes("Total")(cp1.text));
        assert.ok(Str.includes("Untouched section")(cp2.text));
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(cp0.images, 0)), v1BudgetPng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(cp2.images, 0)), v1UntouchedPng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );

        // 5 pages: clean budget + captioned non-containing page capture + layout with aligned lasso
        // + captioned unaligned lasso + clean untouched section.
        assert.equal(annotPdf.pageCount, 5);

        const ap0 = Option.getOrThrow(Arr.get(annotPdf.pages, 0));
        const ap1 = Option.getOrThrow(Arr.get(annotPdf.pages, 1));
        const ap2 = Option.getOrThrow(Arr.get(annotPdf.pages, 2));
        const ap3 = Option.getOrThrow(Arr.get(annotPdf.pages, 3));
        const ap4 = Option.getOrThrow(Arr.get(annotPdf.pages, 4));

        assert.ok(
          Str.includes("naïve façade repair for 5 €")(ap0.text),
          "clean section stays in annotated PDF when full-page capture lacks section content",
        );
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(ap0.images, 0)), v1BudgetPng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );
        assert.ok(
          Str.includes("Page note on Café résumé & naïve façade")(ap1.text),
          "non-containing full-page capture is appended on its own captioned page",
        );
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(ap1.images, 0)), fullPagePng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );
        assert.equal(
          ap2.images.length,
          2,
          "provably aligned lasso is overlaid on the section page",
        );
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(ap2.images, 0)), v1LayoutPng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );
        assert.ok(
          Str.includes("Lasso note on Screen layout")(ap3.text) &&
            Str.includes("Move total up")(ap3.text),
          "unaligned lasso is appended on its own captioned page",
        );
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(ap3.images, 0)), unalignedLassoPng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(ap4.images, 0)), v1UntouchedPng),
          ),
          { maxDiff: 0, diffCount: 0 },
          "sections without notes remain in the annotated PDF",
        );

        // Export document archive (all revisions).
        const expArchive = yield* Effect.promise(() =>
          tool(src, "manual_export", {
            documentId: docId,
            format: "archive",
          }),
        );

        const archResp = yield* httpGet(String(expArchive.data.file.url));

        assert.equal(archResp.status, 200);
        assert.equal(archResp.headers["content-type"], "application/zip");
        const archZip = readZipIndependent(archResp.bytes);

        assert.ok(archZip.has("document.json"));
        assert.ok(archZip.has("manifest.json"));
        assert.ok(archZip.has("revisions/r1/source.json"));
        assert.ok(archZip.has("revisions/r2/source.json"));
        assert.ok(archZip.has("revisions/r1/clean.pdf"));
        assert.ok(archZip.has("revisions/r1/annotated.pdf"));
        assert.ok(archZip.has("revisions/r2/clean.pdf"));
        assert.ok(archZip.has("revisions/r2/annotated.pdf"));
        assert.deepEqual(
          archZip.get("revisions/r1/sections/budget.png")?.bytes,
          Buffer.from(v1BudgetPng),
        );
        assert.deepEqual(
          archZip.get("revisions/r2/sections/layout.png")?.bytes,
          Buffer.from(v2LayoutPng),
        );
        assert.equal(
          archZip.get(`notes/${fullNoteId}/ink.json`)?.bytes.toString("utf8"),
          rawInk1,
          "archive keeps original ink JSON byte for byte",
        );

        const manifestEntry = archZip.get("manifest.json");

        assert.ok(manifestEntry !== undefined);

        const archManifest = yield* Schema.decodeEffect(
          Schema.fromJsonString(ArchiveManifestSchema),
        )(manifestEntry.bytes.toString("utf8"));

        assert.equal(archManifest.format, "manual-document-archive");
        assert.equal(archManifest.version, 1);

        for (const item of archManifest.entries) {
          const actual = archZip.get(item.path);

          assert.ok(actual !== undefined, `manifest entry ${item.path} exists`);
          assert.equal(actual.sha256, item.sha256);
          assert.equal(actual.bytes.byteLength, item.bytes);
        }

        // Workspace backup from `src` -> verify NO secrets leaked -> restore into `dst`.
        const backupMeta = yield* Effect.promise(() => tool(src, "manual_backup", {}));
        const backupResp = yield* httpGet(String(backupMeta.data.file.url));

        assert.equal(backupResp.status, 200);
        assert.equal(backupResp.headers["cache-control"], "no-store");
        assert.equal(backupResp.headers["referrer-policy"], "no-referrer");
        assert.equal(backupResp.headers["x-content-type-options"], "nosniff");

        const backupBytes = backupResp.bytes;
        const backupZip = readZipIndependent(backupBytes);

        for (const path of backupZip.keys()) {
          assert.ok(!Str.includes("credential")(path), `backup must not contain ${path}`);
          assert.ok(!Str.includes("pairing")(path), `backup must not contain ${path}`);
          assert.ok(!Str.includes("token")(path), `backup must not contain ${path}`);
          assert.ok(!Str.includes("connector")(path), `backup must not contain ${path}`);
        }

        const rawBackupText = Buffer.from(backupBytes).toString("latin1");

        assert.ok(!Str.includes(src.agentToken)(rawBackupText));
        assert.ok(!Str.includes(src.deviceToken)(rawBackupText));

        // Seed an untouched sample document in `dst` to verify untouched sample still allows restore!
        dst.app.db.tx(() => {
          dst.app.db.run(
            "INSERT INTO sessions (id, project_key, title, created_by, created_at, updated_at) VALUES ('ses_sample', 'locus', 'Sample', 'sample', 1, 1)",
          );
          dst.app.db.run(
            "INSERT INTO documents (id, session_id, title, latest_revision, created_at, updated_at) VALUES ('doc_sample', 'ses_sample', 'Welcome', 1, 1, 1)",
          );
          dst.app.db.run(
            "INSERT INTO revisions (document_id, revision, source_json, created_at) VALUES ('doc_sample', 1, ?, 1)",
            canonicalJson({
              title: "Welcome",
              sections: [{ id: "intro", title: "Intro", body: "Hello" }],
            }),
          );
        });

        assert.equal(isWorkspaceEmpty(dst.app.db), true, "untouched sample does not block restore");

        const restoreMeta = yield* Effect.promise(() => tool(dst, "manual_restore", {}));

        assert.equal(restoreMeta.data.oneTime, true);
        assert.equal(restoreMeta.data.upload.maxBytes, HOSTED_RESTORE_UPLOAD_BYTES);

        const uploadUrl = String(restoreMeta.data.upload.url);
        const uploadResp = yield* httpPutZip(uploadUrl, backupBytes);

        assert.equal(uploadResp.status, 200);

        const reused = yield* httpPutZip(uploadUrl, backupBytes);

        assert.equal(reused.status, 401);

        const notEmpty = yield* Effect.promise(() => tool(dst, "manual_restore", {}));

        assert.equal(notEmpty.result.isError, true);
        assert.equal(notEmpty.data.error, "workspace_not_empty");

        const dstV1BudgetResp = yield* Effect.promise(() =>
          deviceGet(dst, `/v1/device/documents/${docId}/revisions/1/sections/budget.png`),
        );

        const dstV2LayoutResp = yield* Effect.promise(() =>
          deviceGet(dst, `/v1/device/documents/${docId}/revisions/2/sections/layout.png`),
        );

        // SAFETY: section PNG endpoints return raw Uint8Array bytes for image/png responses.
        assert.deepEqual(Buffer.from(dstV1BudgetResp.body as Uint8Array), Buffer.from(v1BudgetPng));
        // SAFETY: section PNG endpoints return raw Uint8Array bytes for image/png responses.
        assert.deepEqual(Buffer.from(dstV2LayoutResp.body as Uint8Array), Buffer.from(v2LayoutPng));

        const dstInk = dst.app.db.get<{
          ink_json: string;
          status: string;
          resolved_revision: number;
        }>("SELECT ink_json, status, resolved_revision FROM prompts WHERE id = ?", fullNoteId);

        assert.equal(dstInk?.ink_json, rawInk1, "ink JSON restored byte for byte");
        assert.equal(dstInk?.status, "resolved");
        assert.equal(dstInk?.resolved_revision, 2);

        // Revoking the agent credential immediately kills existing download links!
        const secondAgent = src.app.store.createAgentToken("ephemeral-agent");

        const linkCall = yield* Effect.promise(() =>
          mcp(src, "tools/call", { name: "manual_backup", arguments: {} }, secondAgent.token),
        );

        const linkData = yield* Schema.decodeEffect(Schema.fromJsonString(BackupLinkSchema))(
          String(linkCall.body.result.content[0].text),
        );

        const beforeRevoke = yield* httpGet(linkData.file.url);

        assert.equal(beforeRevoke.status, 200);
        assert.equal(src.app.store.revokeCredential(secondAgent.id), true);

        const afterRevoke = yield* httpGet(linkData.file.url);

        assert.equal(
          afterRevoke.status,
          401,
          "download link dies with the credential that created it",
        );

        // Expiring a link causes 401.
        src.app.db.run("UPDATE file_links SET expires_at = 1");
        const expiredRes = yield* httpGet(String(expPdf.data.files.clean.url));

        assert.equal(expiredRes.status, 401);
      }),
    ));

  it("rejects corrupted, unsupported-version, disallowed-entry, truncated and interrupted restores while leaving the workspace empty and reusable", () =>
    inWorker(
      Effect.gen(function* () {
        const tokens = yield* credentials;
        const sent = yield* upload(tokens.device, "restore-src-0001", locusWireframePng());

        assert.equal(sent.status, 202);

        const srcDb = yield* Database;
        const now = yield* Clock.currentTimeMillis;

        srcDb.run(
          "INSERT INTO events (id, name, session_id, document_id, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          "evt_do_not_export",
          "annotation.created",
          null,
          null,
          "{}",
          now,
        );
        srcDb.run(
          "INSERT INTO event_subscriptions (id, principal_id, name, arguments_json, callback_url, secret, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          "sub_do_not_export",
          "agt_1",
          "annotation.created",
          "{}",
          "https://hooks.example/manual",
          "whsec_secret_do_not_export",
          now,
          now,
        );
        srcDb.run(
          "INSERT INTO event_deliveries (subscription_id, event_seq, event_id, state, attempts, next_attempt_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          "sub_do_not_export",
          1,
          "evt_do_not_export",
          "pending",
          0,
          now,
          now,
          now,
        );
        srcDb.run(
          "INSERT INTO event_verifications (principal_id, callback_url, verified_at, expires_at) VALUES (?, ?, ?, ?)",
          "agt_1",
          "https://hooks.example/manual",
          now,
          now + 60_000,
        );
        srcDb.run("UPDATE event_state SET pruned_through_seq = 5 WHERE one = 1");

        srcDb.run(
          "INSERT INTO passkeys (id, credential_id, public_key, counter, label, created_at) VALUES (?, ?, ?, 0, ?, ?)",
          "pk_src_1",
          "passkey_secret_do_not_export",
          Buffer.from("pk_bytes_secret"),
          "Source Passkey",
          now,
        );
        srcDb.run(
          "INSERT INTO recovery_keys (one, key_hash, created_at) VALUES (1, ?, ?)",
          "recovery_secret_do_not_export",
          now,
        );
        srcDb.run(
          "INSERT INTO passkey_challenges (id, kind, challenge, expires_at, created_at) VALUES (?, 'recover', ?, ?, ?)",
          "chg_src_1",
          "challenge_secret_do_not_export",
          now + 60_000,
          now,
        );
        srcDb.run(
          "INSERT INTO browser_sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)",
          "browser_sess_secret_do_not_export",
          now,
          now + 60_000,
        );
        srcDb.run(
          "INSERT INTO oauth_grants (id, client_id, client_name, scope, resource, created_at) VALUES (?, ?, ?, 'mcp', 'https://manual.example/mcp', ?)",
          "grt_src_do_not_export",
          "client_src",
          "Source Client",
          now,
        );
        srcDb.run(
          "INSERT INTO oauth_codes (code_hash, client_id, client_name, redirect_uri, code_challenge, scope, resource, expires_at, created_at) VALUES (?, ?, ?, 'https://app.example/cb', 'chal', 'mcp', 'https://manual.example/mcp', ?, ?)",
          "oauth_code_secret_do_not_export",
          "client_src",
          "Source Client",
          now + 60_000,
          now,
        );
        srcDb.run(
          "INSERT INTO oauth_access_tokens (token_hash, grant_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
          "oauth_access_secret_do_not_export",
          "grt_src_do_not_export",
          now + 60_000,
          now,
        );
        srcDb.run(
          "INSERT INTO oauth_refresh_tokens (token_hash, grant_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
          "oauth_refresh_secret_do_not_export",
          "grt_src_do_not_export",
          now + 60_000,
          now,
        );

        const backupRes = yield* rpc(tokens.agent, "manual_backup", {});
        const backupJson = yield* Effect.promise(() => backupRes.json());
        const rpcDecoded = yield* Schema.decodeUnknownEffect(RpcTextResultSchema)(backupJson);
        const firstText = Option.getOrThrow(Arr.get(rpcDecoded.result.content, 0)).text;

        const backupData = yield* Schema.decodeEffect(Schema.fromJsonString(BackupLinkSchema))(
          firstText,
        );

        assert.equal(backupData.restoreUploadLimitBytes, HOSTED_RESTORE_UPLOAD_BYTES);
        assert.equal(backupData.exceedsRestoreUploadLimit, false);
        assert.equal(backupData.restoreWarning, undefined);

        const backupPath = new URL(backupData.file.url).pathname;
        const downloaded = yield* send(backupPath, { method: "GET" });
        const buf = yield* Effect.promise(() => downloaded.arrayBuffer());
        const validBackup = new Uint8Array(buf);
        const backupEntries = readZipIndependent(validBackup);

        const forbiddenSecrets = [
          "whsec_secret_do_not_export",
          "passkey_secret_do_not_export",
          "recovery_secret_do_not_export",
          "challenge_secret_do_not_export",
          "browser_sess_secret_do_not_export",
          "grt_src_do_not_export",
          "oauth_code_secret_do_not_export",
          "oauth_access_secret_do_not_export",
          "oauth_refresh_secret_do_not_export",
        ];

        for (const [entryPath, entry] of backupEntries) {
          for (const forbidden of ["event", "passkey", "recovery", "browser", "oauth"]) {
            assert.ok(
              !Str.includes(forbidden)(entryPath),
              `excluded table must never be exported: ${entryPath}`,
            );
          }

          const content = entry.bytes.toString("utf8");

          for (const secret of forbiddenSecrets) {
            assert.ok(!Str.includes(secret)(content), `secret ${secret} leaked in ${entryPath}`);
          }
        }

        const targetHost = workerHost();

        yield* Effect.promise(() =>
          inWorker(
            Effect.gen(function* () {
              const targetBackup = yield* WorkspaceBackup;

              const tampered = new Uint8Array(validBackup);

              tampered[tampered.byteLength - 40] = (tampered[tampered.byteLength - 40] ?? 0) ^ 0xff;

              const errTampered = yield* Effect.flip(
                targetBackup.restore(bytesToStream(tampered, 256)),
              );

              assert.ok(errTampered.status >= 400 && errTampered.status < 500);
              const emptyAfterTamper = yield* targetBackup.isEmpty;

              assert.equal(emptyAfterTamper, true);
              assert.equal(targetHost.bucket.objects.size, 0, "no orphan blobs left in R2");

              const errTruncated = yield* Effect.flip(
                targetBackup.restore(bytesToStream(validBackup.subarray(0, 120), 32)),
              );

              assert.equal(errTruncated.code, "truncated_archive");
              const emptyAfterTrunc = yield* targetBackup.isEmpty;

              assert.equal(emptyAfterTrunc, true);

              const badManifest = Buffer.from(
                canonicalJson({
                  format: "manual-workspace-backup",
                  version: 99,
                  createdAt: "2026-12-16T00:00:00Z",
                  counts: {
                    sessions: 0,
                    pageBindings: 0,
                    documents: 0,
                    revisions: 0,
                    renders: 0,
                    prompts: 0,
                    blobs: 0,
                    ink: 0,
                  },
                  entries: [],
                }),
              );

              const badVerZip = yield* collectStream(
                streamZip(
                  streamFromArray([{ path: "manifest.json", bytes: badManifest, compress: false }]),
                ),
              );

              const errVer = yield* Effect.flip(targetBackup.restore(bytesToStream(badVerZip)));

              assert.equal(errVer.code, "unsupported_backup_version");
              const emptyAfterVer = yield* targetBackup.isEmpty;

              assert.equal(emptyAfterVer, true);

              const evilZip = yield* collectStream(
                streamZip(
                  streamFromArray([
                    { path: "credentials.json", bytes: Buffer.from("{}"), compress: false },
                  ]),
                ),
              );

              const errEvil = yield* Effect.flip(targetBackup.restore(bytesToStream(evilZip)));

              assert.equal(errEvil.code, "unexpected_archive_entry");
              const emptyAfterEvil = yield* targetBackup.isEmpty;

              assert.equal(emptyAfterEvil, true);

              const half = Math.floor(validBackup.byteLength * 0.7);
              let emitted = false;

              const interruptedStream = new ReadableStream<Uint8Array>({
                pull(controller) {
                  if (!emitted) {
                    emitted = true;
                    controller.enqueue(validBackup.subarray(0, half));

                    return;
                  }

                  controller.error(new Error("simulated network drop mid-restore"));
                },
              });

              const errInterrupted = yield* Effect.flip(targetBackup.restore(interruptedStream));

              assert.ok(errInterrupted.status >= 400);
              const emptyAfterInterrupt = yield* targetBackup.isEmpty;

              assert.equal(emptyAfterInterrupt, true, "interrupted restore leaves workspace empty");
              assert.equal(
                targetHost.bucket.objects.size,
                0,
                "staged R2 objects are cleaned up after interrupted restore",
              );

              const earlierAlarm = (yield* Clock.currentTimeMillis) + 5_000;

              yield* Effect.promise(() => targetHost.alarm.setAlarm(earlierAlarm));

              const targetDb = yield* Database;
              const targetNow = yield* Clock.currentTimeMillis;

              // Seed target workspace sign-in state; restore must leave it untouched.
              targetDb.run(
                "INSERT INTO passkeys (id, credential_id, public_key, counter, label, created_at) VALUES (?, ?, ?, 0, ?, ?)",
                "pk_dst_keep",
                "dst_passkey_cred_id",
                Buffer.from("dst_pk_bytes"),
                "Target Passkey",
                targetNow,
              );
              targetDb.run(
                "INSERT INTO recovery_keys (one, key_hash, created_at) VALUES (1, ?, ?)",
                "dst_recovery_hash",
                targetNow,
              );
              targetDb.run(
                "INSERT INTO oauth_grants (id, client_id, client_name, scope, resource, created_at) VALUES (?, ?, ?, 'mcp', 'https://manual.example/mcp', ?)",
                "grt_dst_keep",
                "client_dst",
                "Target Client",
                targetNow,
              );

              const ok = yield* targetBackup.restore(bytesToStream(validBackup, 512));

              assert.equal(ok.restored, true);
              assert.equal(ok.counts.prompts, 1);
              assert.equal(ok.counts.blobs, 1);
              const emptyAfterRestore = yield* targetBackup.isEmpty;

              assert.equal(emptyAfterRestore, false);

              const alarmAfterRestore = yield* Effect.promise(() => targetHost.alarm.getAlarm());

              assert.equal(
                alarmAfterRestore,
                earlierAlarm,
                "restore must never delay an earlier workspace alarm",
              );

              const keptPasskey = targetDb.get<{ credential_id: string }>(
                "SELECT credential_id FROM passkeys WHERE id = 'pk_dst_keep'",
              );

              const keptRecovery = targetDb.get<{ key_hash: string }>(
                "SELECT key_hash FROM recovery_keys WHERE one = 1",
              );

              const keptGrant = targetDb.get<{ id: string }>(
                "SELECT id FROM oauth_grants WHERE id = 'grt_dst_keep'",
              );

              const leakedGrant = targetDb.get<{ id: string }>(
                "SELECT id FROM oauth_grants WHERE id = 'grt_src_do_not_export'",
              );

              assert.equal(keptPasskey?.credential_id, "dst_passkey_cred_id");
              assert.equal(keptRecovery?.key_hash, "dst_recovery_hash");
              assert.equal(keptGrant?.id, "grt_dst_keep");
              assert.equal(leakedGrant, undefined);

              const eventCount = targetDb.get<{ count: number }>(
                "SELECT COUNT(*) AS count FROM events",
              )?.count;

              const subCount = targetDb.get<{ count: number }>(
                "SELECT COUNT(*) AS count FROM event_subscriptions",
              )?.count;

              const dlvCount = targetDb.get<{ count: number }>(
                "SELECT COUNT(*) AS count FROM event_deliveries",
              )?.count;

              const verCount = targetDb.get<{ count: number }>(
                "SELECT COUNT(*) AS count FROM event_verifications",
              )?.count;

              assert.equal(eventCount, 0, "restore must not emit events for restored data");
              assert.equal(subCount, 0, "event subscriptions must not be restored");
              assert.equal(dlvCount, 0, "event deliveries must not be restored");
              assert.equal(verCount, 0, "event verifications must not be restored");
            }),
            targetHost,
          ),
        );
      }),
    ));

  it("preserves full text on tall multi-page sections and replaces inline when a full-page capture contains the section", () =>
    runTest(
      Effect.gen(function* () {
        const h = yield* Effect.acquireRelease(
          Effect.promise(() => startHarness({ host: "none" })),
          (harness) => Effect.promise(() => harness.close()),
        );

        const longBody = Arr.join(
          Arr.makeBy(
            48,
            (i) =>
              `Paragraph ${i + 1}: Offline drafts keep queued edits safe on the Nomad until sync succeeds.`,
          ),
          "\n\n",
        );

        const pub = yield* Effect.promise(() =>
          tool(h, "manual_publish", {
            projectKey: "locus",
            title: "Tall Section & Inline Capture Test",
            sections: [
              {
                id: "short",
                title: "Short overview",
                body: "Single-page summary with café budget of 5 €.",
              },
              {
                id: "tall",
                title: "Tall specification",
                body: `${longBody}\n\nClosing line at the very bottom of page two.`,
              },
            ],
          }),
        );

        const docId = String(pub.data.documentId);

        const shortPngResp = yield* Effect.promise(() =>
          deviceGet(h, `/v1/device/documents/${docId}/revisions/1/sections/short.png`),
        );

        // SAFETY: section PNG endpoints return raw Uint8Array bytes for image/png responses.
        const shortPng = shortPngResp.body as Uint8Array;

        // Genuine full-page capture containing the rendered short section: replaces inline cleanly.
        yield* Effect.promise(() =>
          sendPrompt(
            h,
            {
              clientId: "tall-test-short-inline",
              kind: "page",
              target: { pageKey: "pk_short", documentId: docId, revision: 1, sectionId: "short" },
              page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
            },
            shortPng,
          ),
        );

        // Tall section spans multiple Nomad pages: captures of page 0 and page 1 (1404x1872 each)
        // must NEVER replace and truncate the tall section PNG.
        const page0Canvas = new Canvas(1404, 1872);

        page0Canvas.rect(80, 120, 420, 120, 4);

        const page1Canvas = new Canvas(1404, 1872);

        page1Canvas.arrow(300, 400, 300, 180, 4);

        yield* Effect.promise(() =>
          sendPrompt(
            h,
            {
              clientId: "tall-test-page-0",
              kind: "page",
              target: { pageKey: "pk_tall_0", documentId: docId, revision: 1, sectionId: "tall" },
              page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
            },
            page0Canvas.png(),
          ),
        );

        yield* Effect.promise(() =>
          sendPrompt(
            h,
            {
              clientId: "tall-test-page-1",
              kind: "page",
              target: { pageKey: "pk_tall_1", documentId: docId, revision: 1, sectionId: "tall" },
              page: { fileKind: "NOTE", page: 1, width: 1404, height: 1872 },
            },
            page1Canvas.png(),
          ),
        );

        const exp = yield* Effect.promise(() =>
          tool(h, "manual_export", { documentId: docId, revision: 1, format: "pdf" }),
        );

        const annotResp = yield* httpGet(String(exp.data.files.annotated.url));

        assert.equal(annotResp.status, 200);

        const annotPdf = yield* Effect.acquireRelease(
          readPdfIndependent(annotResp.bytes),
          (pdf) => pdf.close,
        );

        // 4 pages: short (1 inline page) + tall full section + tall page 0 capture + tall page 1 capture.
        assert.equal(annotPdf.pageCount, 4);

        const p0 = Option.getOrThrow(Arr.get(annotPdf.pages, 0));
        const p1 = Option.getOrThrow(Arr.get(annotPdf.pages, 1));
        const p2 = Option.getOrThrow(Arr.get(annotPdf.pages, 2));
        const p3 = Option.getOrThrow(Arr.get(annotPdf.pages, 3));

        assert.ok(Str.includes("café budget of 5 €")(p0.text));
        assert.ok(Str.includes("Paragraph 1:")(p1.text));
        assert.ok(
          Str.includes("Closing line at the very bottom of page two.")(p1.text),
          "tall section retains its full text from top to bottom",
        );
        assert.ok(Str.includes("Page note on Tall specification")(p2.text));
        assert.ok(Str.includes("Captured from NOTE page 0")(p2.text));
        assert.ok(Str.includes("Page note on Tall specification")(p3.text));
        assert.ok(Str.includes("Captured from NOTE page 1")(p3.text));
      }),
    ));

  it("warns at backup time when estimated workspace archive exceeds the 100 MB hosted restore limit", () =>
    inWorker(
      Effect.gen(function* () {
        const tokens = yield* credentials;
        const db = yield* Database;
        const now = yield* Clock.currentTimeMillis;

        db.run(
          "INSERT INTO sessions (id, project_key, title, created_by, created_at, updated_at) VALUES ('ses_big', 'locus', 'Big Workspace', 'device', ?, ?)",
          now,
          now,
        );

        // Record metadata for 11 referenced blobs totaling 110 MB (exceeds HOSTED_RESTORE_UPLOAD_BYTES).
        for (let i = 0; i < 11; i += 1) {
          const id = `blob_big_${i}`;

          db.run(
            "INSERT INTO blobs (id, mime, width, height, sha256, bytes, created_at) VALUES (?, 'image/png', 1404, 1872, ?, ?, ?)",
            id,
            `deadbeef${i}`,
            new Uint8Array(0),
            now,
          );
          db.run(
            "INSERT INTO r2_objects (id, size, created_at) VALUES (?, ?, ?)",
            id,
            10_000_000,
            now,
          );
          db.run(
            "INSERT INTO prompts (id, device_id, client_id, request_hash, session_id, kind, meta_json, image_blob_id, status, created_at) VALUES (?, 'dev_1', ?, ?, 'ses_big', 'page', '{}', ?, 'received', ?)",
            `ann_big_${i}`,
            `big-client-${i}`,
            `req_hash_${i}`,
            id,
            now,
          );
        }

        const backupRes = yield* rpc(tokens.agent, "manual_backup", {});
        const backupJson = yield* Effect.promise(() => backupRes.json());
        const rpcDecoded = yield* Schema.decodeUnknownEffect(RpcTextResultSchema)(backupJson);
        const firstText = Option.getOrThrow(Arr.get(rpcDecoded.result.content, 0)).text;

        const backupData = yield* Schema.decodeEffect(Schema.fromJsonString(BackupLinkSchema))(
          firstText,
        );

        assert.equal(backupData.restoreUploadLimitBytes, HOSTED_RESTORE_UPLOAD_BYTES);
        assert.equal(backupData.exceedsRestoreUploadLimit, true);
        assert.ok(
          backupData.restoreWarning !== undefined &&
            Str.includes("100 MB")(backupData.restoreWarning) &&
            Str.includes("413")(backupData.restoreWarning),
          "manual_backup warns upfront about the 100 MB Cloudflare upload cap",
        );
      }),
    ));

  it("streams a workspace larger than the V8 heap ceiling (~77 MiB in 64 MiB max-old-space-size)", () =>
    Effect.gen(function* () {
      const script = fileURLToPath(new URL("./fixtures/largeWorkspaceChild.ts", import.meta.url));

      const child = yield* ChildProcess.make(
        process.execPath,
        ["--max-old-space-size=64", "--expose-gc", script],
        {
          forceKillAfter: "5 seconds",
        },
      );

      const stdout = yield* child.stdout.pipe(Stream.decodeText, Stream.mkString);
      const exitCode = yield* child.exitCode;

      assert.equal(exitCode, 0);

      const report = yield* Schema.decodeEffect(Schema.fromJsonString(LargeReportSchema))(
        Str.trim(stdout),
      );

      assert.equal(report.ok, true);
      assert.equal(report.blobCount, 18);
      assert.ok(report.totalBlobBytes > 75 * 1024 * 1024);
      assert.ok(report.peakHeapBytes < 64 * 1024 * 1024);
      // A paused reader: at most the blob being written and the next one are read, and held.
      assert.ok(report.pausedReads <= 2, `${report.pausedReads} blobs read for one chunk`);
      assert.ok(
        report.pausedArrayBufferBytes < 16 * 1024 * 1024,
        `${report.pausedArrayBufferBytes} bytes held for a paused reader`,
      );
      assert.equal(report.readsAfterCancel, 0);
      // Streaming end to end: each blob read once, far less than the workspace held at a time.
      assert.equal(report.backupReads, report.blobCount);
      assert.ok(
        report.peakArrayBufferBytes < 40 * 1024 * 1024,
        `${report.peakArrayBufferBytes} ArrayBuffer bytes at the peak`,
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
      Effect.runPromise,
    ));
});
