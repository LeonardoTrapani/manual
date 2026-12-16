// Generates the three export proof files in git-ignored `output/`:
//   - output/clean.pdf
//   - output/annotated.pdf
//   - output/document-archive.zip
// Uses synthetic data against a throwaway local Manual instance and verifies every output with
// independent PDF (pdfjs-dist) and ZIP (node:zlib) readers.

import assert from "node:assert/strict";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Layer, Path, Schema } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Str from "effect/String";

import { canonicalJson } from "../src/core/ids.ts";
import { figureTotalAtBottom } from "../test/fixtures/locusScenario.ts";
import { maxPixelDiffAgainstPng, readPdfIndependent } from "../test/fixtures/pdfRead.ts";
import { Canvas, locusWireframePng, moveTotalUpArrowPng } from "../test/fixtures/synth.ts";
import { GLYPH_SECTION } from "../test/fixtures/textInk.ts";
import { readZipIndependent } from "../test/fixtures/zipRead.ts";
import { deviceGet, startHarness, tool } from "../test/helpers.ts";

const PromptRes = Schema.Struct({
  prompt: Schema.Struct({ id: Schema.String, sessionId: Schema.String }),
});

class ProofError extends Schema.TaggedError<ProofError, { readonly brand: unique symbol }>()(
  "ProofError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Unknown),
  },
) {}

const tryAsync = <A>(evaluate: () => Promise<A>) =>
  Effect.tryPromise({
    try: evaluate,
    catch: (cause) => ProofError.make({ message: String(cause), cause }),
  });

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const outDir = path.resolve(process.argv[2] ?? "output");

  yield* fs.makeDirectory(outDir, { recursive: true });

  const h = yield* Effect.acquireRelease(
    tryAsync(() => startHarness({ host: "none" })),
    (harness) => Effect.ignore(tryAsync(() => harness.close())),
  );

  const postPrompt = (form: FormData) =>
    Effect.gen(function* () {
      const req = HttpClientRequest.bodyFormData(
        HttpClientRequest.bearerToken(
          HttpClientRequest.post(`${h.url}/v1/device/prompts`),
          h.deviceToken,
        ),
        form,
      );

      const res = yield* HttpClient.execute(req);
      const text = yield* res.text;

      return yield* Schema.decodeEffect(Schema.fromJsonString(PromptRes))(text);
    });

  const downloadBytes = (url: string) =>
    Effect.gen(function* () {
      const res = yield* HttpClient.execute(HttpClientRequest.get(url));
      const buf = yield* res.arrayBuffer;

      return new Uint8Array(buf);
    });

  const wireframe = locusWireframePng();
  const arrow = moveTotalUpArrowPng();

  const rawInk =
    '{"coordSpace":"android_px",  "proof": true, "strokes": [[[120, 140], [380, 260]]]}';

  const form1 = new FormData();

  form1.set(
    "meta",
    canonicalJson({
      clientId: "proof-page-0001",
      kind: "page",
      target: { pageKey: "pk_proof_1", projectKey: "locus" },
      page: { fileKind: "NOTE", page: 0, width: 702, height: 936 },
    }),
  );
  form1.set("image", new Blob([wireframe], { type: "image/png" }), "page.png");

  const r1 = yield* postPrompt(form1);

  const pub = yield* tryAsync(() =>
    tool(h, "manual_publish", {
      sessionId: r1.prompt.sessionId,
      title: "Spese di più città",
      sections: [
        GLYPH_SECTION,
        {
          id: "layout",
          title: "Layout schermo",
          body: `Revisione iniziale con nota allegata:\n\n![wireframe](annotation:${r1.prompt.id})`,
          figure: figureTotalAtBottom,
        },
        {
          id: "notes-free",
          title: "Note di chiusura",
          body: "Questa sezione non ha annotazioni e rimane pulita in entrambi i PDF.",
        },
      ],
      resolves: [r1.prompt.id],
    }),
  );

  const documentId = String(pub.data.documentId);

  const v1GlyphResp = yield* tryAsync(() =>
    deviceGet(h, `/v1/device/documents/${documentId}/revisions/1/sections/glyphs.png`),
  );

  // SAFETY: section PNG endpoint returns raw Uint8Array bytes for image/png responses.
  const v1GlyphPng = v1GlyphResp.body as Uint8Array;

  const fullCanvas = new Canvas(1404, 1872);

  fullCanvas.rect(72, 120, 620, 140, 4);
  fullCanvas.arrow(380, 460, 380, 270, 5);
  const fullPagePng = fullCanvas.png();

  const form2 = new FormData();

  form2.set(
    "meta",
    canonicalJson({
      clientId: "proof-full-0002",
      kind: "lasso",
      target: { pageKey: "pk_proof_doc1", documentId, revision: 1, sectionId: "glyphs" },
      page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
      rect: { x: 72, y: 120, width: 620, height: 140 },
    }),
  );
  form2.set("image", new Blob([arrow], { type: "image/png" }), "lasso.png");
  form2.set("page", new Blob([fullPagePng], { type: "image/png" }), "page.png");
  form2.set("ink", rawInk);

  const r2 = yield* postPrompt(form2);

  const form3 = new FormData();

  form3.set(
    "meta",
    canonicalJson({
      clientId: "proof-lasso-0003",
      kind: "lasso",
      target: { pageKey: "pk_proof_doc2", documentId, revision: 1, sectionId: "layout" },
      page: { fileKind: "NOTE", page: 1, width: 1404, height: 1872 },
      rect: { x: 100, y: 200, width: 400, height: 520 },
      text: "Sposta il totale in alto",
    }),
  );
  form3.set("image", new Blob([arrow], { type: "image/png" }), "lasso.png");

  yield* postPrompt(form3);

  yield* tryAsync(() =>
    tool(h, "manual_update", {
      documentId,
      baseRevision: 1,
      sections: [
        GLYPH_SECTION,
        { id: "layout", title: "Layout v2", body: "Totale spostato in alto dopo le note." },
        { id: "notes-free", title: "Note di chiusura", body: "Invariata in v2." },
      ],
      resolves: [r2.prompt.id],
      note: "Applied Nomad feedback",
    }),
  );

  const pdfLinks = yield* tryAsync(() =>
    tool(h, "manual_export", {
      documentId,
      revision: 1,
      format: "pdf",
    }),
  );

  const archiveLink = yield* tryAsync(() =>
    tool(h, "manual_export", {
      documentId,
      format: "archive",
    }),
  );

  const cleanBytes = yield* downloadBytes(String(pdfLinks.data.files.clean.url));
  const annotBytes = yield* downloadBytes(String(pdfLinks.data.files.annotated.url));
  const archiveBytes = yield* downloadBytes(String(archiveLink.data.file.url));

  const cleanPath = path.join(outDir, "clean.pdf");
  const annotPath = path.join(outDir, "annotated.pdf");
  const archivePath = path.join(outDir, "document-archive.zip");

  yield* fs.writeFile(cleanPath, cleanBytes);
  yield* fs.writeFile(annotPath, annotBytes);
  yield* fs.writeFile(archivePath, archiveBytes);

  const cleanPdf = yield* Effect.acquireRelease(readPdfIndependent(cleanBytes), (pdf) => pdf.close);

  const annotPdf = yield* Effect.acquireRelease(readPdfIndependent(annotBytes), (pdf) => pdf.close);

  const zip = readZipIndependent(archiveBytes);

  const firstPage = yield* Effect.fromOption(Arr.get(cleanPdf.pages, 0)).pipe(
    Effect.mapError((cause) => ProofError.make({ message: "clean PDF has no page 0", cause })),
  );

  const firstImg = yield* Effect.fromOption(Arr.get(firstPage.images, 0)).pipe(
    Effect.mapError((cause) =>
      ProofError.make({ message: "clean PDF page 0 has no image", cause }),
    ),
  );

  const pixelDiff = yield* Effect.fromOption(maxPixelDiffAgainstPng(firstImg, v1GlyphPng)).pipe(
    Effect.mapError((cause) =>
      ProofError.make({ message: "clean PDF page 0 dimensions mismatch", cause }),
    ),
  );

  assert.equal(cleanPdf.pageCount, 3);
  assert.ok(Str.includes("Perché costa 5 €")(firstPage.text));
  assert.deepEqual(pixelDiff, { maxDiff: 0, diffCount: 0 });
  assert.equal(annotPdf.pageCount, 4);
  assert.equal(zip.get(`notes/${r2.prompt.id}/ink.json`)?.bytes.toString("utf8"), rawInk);

  process.stdout.write(
    `${canonicalJson({
      cleanPdf: { path: cleanPath, bytes: cleanBytes.byteLength, pages: cleanPdf.pageCount },
      annotatedPdf: { path: annotPath, bytes: annotBytes.byteLength, pages: annotPdf.pageCount },
      archive: { path: archivePath, bytes: archiveBytes.byteLength, entries: zip.size },
    })}\n`,
  );
});

const platform = Layer.merge(NodeServices.layer, FetchHttpClient.layer);

NodeRuntime.runMain(program.pipe(Effect.scoped, Effect.provide(platform)));
