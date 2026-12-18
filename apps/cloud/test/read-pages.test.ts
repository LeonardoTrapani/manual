import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Schema } from "effect";
import * as Arr from "effect/Array";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Str from "effect/String";
import { diagramPdf, markerOf, pageSizeOf } from "manual/test/fixtures/diagramPdf.ts";
import { decodePng, type GrayImage } from "manual/test/fixtures/pngDecode.ts";

import { call, mcpClient, provisioned } from "./fixtures/clients.ts";
import { run, runningStack, stateDirectory } from "./fixtures/stack.ts";

/**
 * manual_read_pages on workerd: the space streams the stored PDF from R2 to the renderer Worker,
 * where PDFium (WebAssembly) draws the pages; another workspace cannot read them.
 */

const UploadLink = Schema.Struct({ upload: Schema.Struct({ url: Schema.String }) });

const Uploaded = Schema.Struct({
  documentId: Schema.String,
  pageCount: Schema.NullOr(Schema.Finite),
});

const Read = Schema.Struct({
  pageCount: Schema.Finite,
  pages: Schema.Array(
    Schema.Struct({
      page: Schema.Finite,
      width: Schema.Finite,
      height: Schema.Finite,
      complete: Schema.Boolean,
    }),
  ),
});

const Refused = Schema.Struct({ error: Schema.String });

/** Luma at the page's point (x, y from the top-left corner). */
const lumaAt = (image: GrayImage, index: number, x: number, y: number) => {
  const size = pageSizeOf(index);
  const row = Math.round((y * image.height) / size.height);

  return image.px[row * image.width + Math.round((x * image.width) / size.width)] ?? 255;
};

/** Dark pixels in a band of the image, as a share of it. */
const darkShare = (image: GrayImage, index: number, top: number, bottom: number) => {
  const size = pageSizeOf(index);
  const from = Math.round((top * image.height) / size.height);
  const to = Math.round((bottom * image.height) / size.height);
  const band = image.px.subarray(from * image.width, to * image.width);

  return Arr.reduce(band, 0, (dark, luma) => (luma < 128 ? dark + 1 : dark)) / band.length;
};

describe("manual_read_pages on workerd", () => {
  it("draws any page with PDFium in the renderer Worker, caches it, and keeps workspaces apart", () =>
    run(
      Effect.gen(function* () {
        const directory = yield* stateDirectory;
        const url = yield* runningStack(directory);
        const spaceA = yield* provisioned(url, "Workspace A");
        const spaceB = yield* provisioned(url, "Workspace B");
        const agentA = yield* mcpClient(url, spaceA.agent);
        const agentB = yield* mcpClient(url, spaceB.agent);
        const pdf = diagramPdf({ pages: 8 });

        const { data: link } = yield* call(
          agentA,
          "manual_upload_pdf",
          { title: "Field guide", projectKey: "locus" },
          UploadLink,
        );

        const request = HttpClientRequest.put(link.upload.url);

        const response = yield* HttpClient.execute(
          HttpClientRequest.bodyUint8Array(request, pdf, "application/pdf"),
        );

        const text = yield* response.text;
        const uploaded = yield* Schema.decodeEffect(Schema.fromJsonString(Uploaded))(text);

        assert.equal(uploaded.pageCount, 8);

        const args = { documentId: uploaded.documentId, revision: 1, pages: [1, 3, 8] };
        const first = yield* call(agentA, "manual_read_pages", args, Read);

        assert.equal(first.data.pageCount, 8);
        assert.deepEqual(
          Arr.map(first.data.pages, (page) => [page.page, page.complete]),
          [
            [1, true],
            [3, true],
            [8, true],
          ],
        );
        assert.equal(first.images.length, 3);

        Arr.forEach([0, 2, 7], (index, nth) => {
          const image = decodePng(first.images[nth] ?? new Uint8Array());
          const marker = markerOf(index);
          const elsewhere = markerOf(index + 1);

          assert.equal(Math.max(image.width, image.height), 1568);
          assert.ok(lumaAt(image, index, marker.x + 20, marker.y + 20) < 64, `page ${index + 1}`);
          assert.ok(lumaAt(image, index, elsewhere.x + 20, marker.y + 20) > 200);
          assert.ok(darkShare(image, index, 76, 98) > 0.02, "heading");
          assert.ok(darkShare(image, index, 110, 124) > 0.005, "body text");
        });

        // The second read comes from the cache, byte for byte.
        const second = yield* call(agentA, "manual_read_pages", args, Read);

        assert.deepEqual(
          Arr.map(second.images, (image) => image.toString("base64")),
          Arr.map(first.images, (image) => image.toString("base64")),
        );

        // Workspace B knows no such document, and its own upload is drawn by the same Worker.
        const foreign = yield* call(agentB, "manual_read_pages", args, Refused);

        assert.equal(foreign.data.error, "not_found");
        assert.equal(foreign.images.length, 0);

        const outOfRange = yield* call(
          agentA,
          "manual_read_pages",
          { ...args, pages: [9] },
          Refused,
        );

        assert.equal(outOfRange.data.error, "page_out_of_range");

        assert.ok(Str.isNonEmpty(uploaded.documentId));
      }),
    ));
});
