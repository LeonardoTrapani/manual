import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Option, type Scope } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Str from "effect/String";

import { merge3, typefaceOf, type DocSource } from "../src/core/document.ts";
import { readPdfIndependent } from "./fixtures/pdfRead.ts";
import { decodePng } from "./fixtures/pngDecode.ts";
import { Canvas } from "./fixtures/synth.ts";
import { readZipIndependent } from "./fixtures/zipRead.ts";
import { deviceGet, sendPrompt, startHarness, tool, type Harness } from "./helpers.ts";
import { first } from "../src/core/sql.ts";

/** A document's typeface from the first publish to a restored backup, through a real local Manual. */

const run = <A, E>(program: Effect.Effect<A, E, HttpClient.HttpClient | Scope.Scope>) =>
  program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.runPromise);

const manual = Effect.acquireRelease(
  Effect.promise(() => startHarness()),
  (harness) => Effect.promise(() => harness.close()),
);

const manualWithSample = Effect.acquireRelease(
  Effect.promise(() => startHarness({ sample: true })),
  (harness) => Effect.promise(() => harness.close()),
);

const call = (harness: Harness, name: string, args: Parameters<typeof tool>[2]) =>
  Effect.promise(() => tool(harness, name, args));

const sectionPng = (harness: Harness, documentId: string, revision: number, section: string) =>
  Effect.promise(() =>
    deviceGet(
      harness,
      `/v1/device/documents/${documentId}/revisions/${revision}/sections/${section}.png`,
    ),
  ).pipe(
    Effect.map(({ body, status }) => {
      assert.equal(status, 200);

      // SAFETY: the route answers 200 with image/png, which `deviceGet` returns as bytes.
      return Buffer.from(body as Uint8Array);
    }),
  );

const download = (url: string) =>
  HttpClient.execute(HttpClientRequest.get(url)).pipe(
    Effect.flatMap((response) => response.arrayBuffer),
    Effect.map((bytes) => new Uint8Array(bytes)),
  );

const FIRST = { id: "first", title: "The last line", body: "Perché il caffè è già freddo?" };

const SECOND = { id: "second", title: "Two clocks", body: "A line that will change." };

const SOURCE = { projectKey: "locus", title: "A long read", sections: [FIRST, SECOND] };

const published = (harness: Harness, typeface: string) =>
  call(harness, "manual_publish", { ...SOURCE, typeface });

/** The smallest box around the dark pixels. */
const darkBox = (width: number, height: number, dark: (x: number, y: number) => boolean) => {
  const pixels = Arr.filter(Arr.range(0, width * height - 1), (at) =>
    dark(at % width, Math.floor(at / width)),
  );

  const columns = Arr.map(pixels, (at) => at % width);
  const rows = Arr.map(pixels, (at) => Math.floor(at / width));

  return {
    left: Arr.reduce(columns, width, (least, x) => Math.min(least, x)),
    top: Arr.reduce(rows, height, (least, y) => Math.min(least, y)),
    right: Arr.reduce(columns, 0, (most, x) => Math.max(most, x)),
    bottom: Arr.reduce(rows, 0, (most, y) => Math.max(most, y)),
  };
};

describe("a document's typeface", () => {
  it("is fixed at publish, inherited by updates, and leaves untouched sections as they were", () =>
    run(
      Effect.gen(function* () {
        const harness = yield* manual;
        const { data } = yield* published(harness, "serif");
        const documentId = String(data.documentId);
        const before = yield* sectionPng(harness, documentId, 1, "first");

        assert.equal(data.typeface, "serif");

        const refused = yield* call(harness, "manual_update", {
          documentId,
          baseRevision: 1,
          typeface: "mono",
          sections: [FIRST, SECOND],
        });

        assert.equal(refused.result.isError, true);
        assert.equal(refused.data.error, "typeface_immutable");

        const changed = { ...SECOND, body: "A line that has changed." };

        const updated = yield* call(harness, "manual_update", {
          documentId,
          baseRevision: 1,
          sections: [FIRST, changed],
        });

        assert.deepEqual([updated.data.revision, updated.data.typeface], [2, "serif"]);

        // The footer names the revision: everything above its rule is the same drawing.
        const one = decodePng(before);
        const second = yield* sectionPng(harness, documentId, 2, "first");
        const again = yield* sectionPng(harness, documentId, 1, "first");
        const two = decodePng(second);
        const aboveFooter = one.width * (one.height - 90);

        assert.deepEqual([two.width, two.height], [one.width, one.height]);
        assert.ok(
          Buffer.from(one.px.subarray(0, aboveFooter)).equals(
            Buffer.from(two.px.subarray(0, aboveFooter)),
          ),
        );
        assert.ok(before.equals(again), "the first revision stays as it was drawn");

        const merged = yield* call(harness, "manual_update", {
          documentId,
          baseRevision: 1,
          sections: [{ ...FIRST, body: "An edit from an older revision." }, SECOND],
        });

        assert.deepEqual(
          [merged.data.revision, merged.data.merged, merged.data.typeface],
          [3, true, "serif"],
        );

        const read = yield* call(harness, "manual_list", { documentId });

        assert.equal(read.data.typeface, "serif");
      }),
    ));

  it("is mono when none is named, and anything else is refused", () =>
    run(
      Effect.gen(function* () {
        const harness = yield* manual;
        const plain = yield* call(harness, "manual_publish", SOURCE);
        const unknown = yield* published(harness, "comic");

        assert.equal(plain.data.typeface, "mono");
        assert.equal(unknown.data.error, "invalid_source");

        const stored = first(
          harness.app.db.sql.exec<{ source_json: string }>(
            "SELECT source_json FROM revisions WHERE document_id = ?",
            String(plain.data.documentId),
          ),
        );

        assert.ok(!Str.includes("typeface")(stored?.source_json ?? ""), "the source is unchanged");
      }),
    ));

  it("survives a merge of two sides", () => {
    const base: DocSource = { title: "T", typeface: "serif", sections: [FIRST, SECOND] };
    const ours = { ...base, sections: [{ ...FIRST, body: "ours" }, SECOND] };
    const current = { ...base, sections: [FIRST, { ...SECOND, body: "theirs" }] };
    const merged = merge3(base, current, ours);

    assert.ok(merged.ok);
    assert.equal(typefaceOf(merged.source), "serif");
  });

  it("goes through export, backup and restore, with ink on the same spot of the page", () =>
    run(
      Effect.gen(function* () {
        const source = yield* manual;
        const { data } = yield* published(source, "serif");
        const documentId = String(data.documentId);
        const drawing = yield* sectionPng(source, documentId, 1, "first");
        const rect = { x: 400, y: 250, width: 120, height: 60 };
        const canvas = new Canvas(rect.width, rect.height);

        canvas.rect(10, 10, 100, 40, 4);

        const ink = canvas.png();

        const sent = yield* Effect.promise(() =>
          sendPrompt(
            source,
            {
              clientId: "serif-lasso-0001",
              kind: "lasso",
              target: { pageKey: "pk_serif", documentId, revision: 1, sectionId: "first" },
              page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
              rect,
            },
            ink,
          ),
        );

        assert.equal(sent.status, 202);

        const exported = yield* call(source, "manual_export", { documentId, format: "pdf" });
        const bytes = yield* download(String(exported.data.files.annotated.url));
        const pdf = yield* Effect.acquireRelease(readPdfIndependent(bytes), (doc) => doc.close);
        const page = Option.getOrThrow(Arr.head(pdf.pages));

        // One PDF pixel per page pixel: 300 / 72.
        const shown = yield* page.renderRgba(300 / 72);
        const clean = decodePng(drawing);
        const lasso = decodePng(ink);

        // What the PDF darkens is the ink, moved to where it was drawn and nowhere else.
        const added = darkBox(shown.width, shown.height, (x, y) => {
          const now = shown.data[(y * shown.width + x) * 4] ?? 255;

          return now < 128 && (clean.px[y * clean.width + x] ?? 0) > 192;
        });

        const drawn = darkBox(
          lasso.width,
          lasso.height,
          (x, y) => (lasso.px[y * lasso.width + x] ?? 255) < 128,
        );

        const expected = [
          drawn.left + rect.x,
          drawn.top + rect.y,
          drawn.right + rect.x,
          drawn.bottom + rect.y,
        ];

        for (const [edge, at] of [added.left, added.top, added.right, added.bottom].entries()) {
          const distance = Math.abs(at - (expected[edge] ?? 0));

          assert.ok(distance <= 1, `edge ${edge} is ${distance} px off`);
        }

        assert.ok(Str.includes(FIRST.body)(page.text));

        const archive = yield* call(source, "manual_export", { documentId, format: "archive" });
        const zip = yield* download(String(archive.data.file.url));
        const files = readZipIndependent(zip);
        const archived = files.get("revisions/r1/source.json")?.bytes.toString("utf8") ?? "";

        assert.match(archived, /"typeface":\s*"serif"/u);

        // An untouched onboarding sample must not block restoring a serif backup.
        const target = yield* manualWithSample;

        assert.equal(target.app.store.listDocuments()[0]?.title, "Welcome to Manual");

        const backup = yield* call(source, "manual_backup", {});
        const restore = yield* call(target, "manual_restore", {});

        const workspace = yield* download(String(backup.data.file.url));

        const put = HttpClientRequest.bodyUint8Array(
          HttpClientRequest.put(String(restore.data.upload.url)),
          workspace,
          "application/zip",
        );

        const stored = yield* HttpClient.execute(put);

        assert.equal(stored.status, 200);
        assert.deepEqual(
          Arr.map(target.app.store.listDocuments(), (doc) => doc.id),
          [documentId],
        );

        const restored = yield* call(target, "manual_list", { documentId });

        assert.equal(restored.data.typeface, "serif");

        const redrawn = yield* sectionPng(target, documentId, 1, "first");

        assert.ok(drawing.equals(redrawn));

        // Clean streaming PDF from the restored serif document keeps every section's text.
        const restoredExport = yield* call(target, "manual_export", { documentId, format: "pdf" });
        const cleanBytes = yield* download(String(restoredExport.data.files.clean.url));

        const cleanPdf = yield* Effect.acquireRelease(
          readPdfIndependent(cleanBytes),
          (doc) => doc.close,
        );

        assert.equal(cleanPdf.pageCount, 2);
        assert.ok(Str.includes(FIRST.body)(Option.getOrThrow(Arr.get(cleanPdf.pages, 0)).text));
        assert.ok(Str.includes(SECOND.body)(Option.getOrThrow(Arr.get(cleanPdf.pages, 1)).text));
      }),
    ));
});
