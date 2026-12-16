// Generates the three export proof files in git-ignored `output/`:
//   - output/clean.pdf
//   - output/annotated.pdf
//   - output/document-archive.zip
// Uses the real 12-section `longplan` document (`test/fixtures/longplan/v1.json`, `v2.json`) and
// real marked Nomad pages (`marked/02.png`, `marked/06.png`, `marked/11.png`), including two notes
// on section 06 (`stop`), and verifies every output with independent PDF (pdfjs-dist) and ZIP
// (node:zlib) readers.

import assert from "node:assert/strict";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Layer, Path, Schema } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Str from "effect/String";

import { canonicalJson } from "../src/core/ids.ts";
import { jsonText } from "../src/core/json.ts";
import { maxPixelDiffAgainstPng, readPdfIndependent } from "../test/fixtures/pdfRead.ts";
import { moveTotalUpArrowPng } from "../test/fixtures/synth.ts";
import { readZipIndependent } from "../test/fixtures/zipRead.ts";
import { startHarness } from "../test/helpers.ts";

const PromptRes = Schema.Struct({
  prompt: Schema.Struct({ id: Schema.String, sessionId: Schema.String }),
});

const RpcEnvelope = Schema.Struct({
  result: Schema.Struct({
    content: Schema.Array(Schema.Struct({ text: Schema.String })),
  }),
});

const PublishData = Schema.Struct({
  documentId: Schema.String,
  revision: Schema.Finite,
});

const PdfExportData = Schema.Struct({
  files: Schema.Struct({
    clean: Schema.Struct({ url: Schema.String }),
    annotated: Schema.Struct({ url: Schema.String }),
  }),
});

const ArchiveExportData = Schema.Struct({
  file: Schema.Struct({ url: Schema.String }),
});

const PlanDoc = Schema.Struct({
  title: Schema.String,
  sections: Schema.Array(Schema.Json),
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
  const fixtureDir = path.resolve("test/fixtures/longplan");

  const dejavuFont = path.resolve(
    "apps/cloud/node_modules/dejavu-fonts-ttf/ttf/DejaVuSansMono.ttf",
  );

  yield* fs.makeDirectory(outDir, { recursive: true });

  const h = yield* Effect.acquireRelease(
    tryAsync(() =>
      startHarness({
        host: "none",
        projects: [{ key: "launch", label: "Launch Plan" }],
        render: { fontFamily: "DejaVu Sans Mono", fontFile: dejavuFont },
      }),
    ),
    (harness) => Effect.ignore(tryAsync(() => harness.close())),
  );

  const baseUrl = h.url;
  const deviceToken = h.deviceToken;
  const agentToken = h.agentToken;

  const callTool = <S extends Schema.Top & Schema.Decoder<unknown>>(
    name: string,
    args: Readonly<Record<string, Schema.Json>>,
    schema: S,
  ) =>
    Effect.gen(function* () {
      const reqBody = yield* jsonText({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      });

      const req = HttpClientRequest.bodyText(
        HttpClientRequest.bearerToken(HttpClientRequest.post(`${baseUrl}/mcp`), agentToken),
        reqBody,
        "application/json",
      );

      const res = yield* HttpClient.execute(req);
      const text = yield* res.text;

      assert.equal(res.status, 200, `MCP ${name} failed: ${text}`);
      const env = yield* Schema.decodeEffect(Schema.fromJsonString(RpcEnvelope))(text);

      const first = yield* Effect.fromOption(Arr.get(env.result.content, 0)).pipe(
        Effect.mapError((cause) => ProofError.make({ message: `Empty MCP ${name} reply`, cause })),
      );

      return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(first.text);
    });

  const postPrompt = (form: FormData) =>
    Effect.gen(function* () {
      const req = HttpClientRequest.bodyFormData(
        HttpClientRequest.bearerToken(
          HttpClientRequest.post(`${baseUrl}/v1/device/prompts`),
          deviceToken,
        ),
        form,
      );

      const res = yield* HttpClient.execute(req);
      const text = yield* res.text;

      assert.equal(res.status, 202, `Prompt upload failed: ${text}`);

      return yield* Schema.decodeEffect(Schema.fromJsonString(PromptRes))(text);
    });

  const downloadBytes = (url: string, bearer?: string) =>
    Effect.gen(function* () {
      const baseReq = HttpClientRequest.get(url);
      const req = bearer === undefined ? baseReq : HttpClientRequest.bearerToken(baseReq, bearer);
      const res = yield* HttpClient.execute(req);

      assert.equal(res.status, 200, `GET ${url} returned ${res.status}`);
      const buf = yield* res.arrayBuffer;

      return new Uint8Array(buf);
    });

  const v1Text = yield* fs.readFileString(path.join(fixtureDir, "v1.json"));
  const v2Text = yield* fs.readFileString(path.join(fixtureDir, "v2.json"));
  const v1Doc = yield* Schema.decodeEffect(Schema.fromJsonString(PlanDoc))(v1Text);
  const v2Doc = yield* Schema.decodeEffect(Schema.fromJsonString(PlanDoc))(v2Text);

  const marked02 = yield* fs.readFile(path.join(fixtureDir, "marked", "02.png"));
  const marked06 = yield* fs.readFile(path.join(fixtureDir, "marked", "06.png"));
  const marked11 = yield* fs.readFile(path.join(fixtureDir, "marked", "11.png"));
  const lassoArrow = moveTotalUpArrowPng();

  const pub = yield* callTool(
    "manual_publish",
    {
      projectKey: "launch",
      title: v1Doc.title,
      sections: v1Doc.sections,
    },
    PublishData,
  );

  const documentId = pub.documentId;

  const v1RolloutPng = yield* downloadBytes(
    `${baseUrl}/v1/device/documents/${documentId}/revisions/1/sections/rollout.png`,
    deviceToken,
  );

  const rawInk02 =
    '{"coordSpace":"android_px",  "section": "rollout", "strokes": [[[84, 480], [330, 560]]]}';

  const form02 = new FormData();

  form02.set(
    "meta",
    canonicalJson({
      clientId: "proof-longplan-02",
      kind: "page",
      target: { pageKey: "pk_lp_02", documentId, revision: 1, sectionId: "rollout" },
      page: { fileKind: "NOTE", page: 0, width: 1404, height: 1840 },
    }),
  );
  form02.set("image", new Blob([marked02], { type: "image/png" }), "02.png");
  form02.set("ink", rawInk02);

  const note02 = yield* postPrompt(form02);

  const rawInk06 =
    '{"coordSpace":"android_px",  "section": "stop", "strokes": [[[64, 510], [740, 495]]]}';

  const form06a = new FormData();

  form06a.set(
    "meta",
    canonicalJson({
      clientId: "proof-longplan-06a",
      kind: "page",
      target: { pageKey: "pk_lp_06", documentId, revision: 1, sectionId: "stop" },
      page: { fileKind: "NOTE", page: 0, width: 1404, height: 1840 },
    }),
  );
  form06a.set("image", new Blob([marked06], { type: "image/png" }), "06.png");
  form06a.set("ink", rawInk06);

  const note06a = yield* postPrompt(form06a);

  const form06b = new FormData();

  form06b.set(
    "meta",
    canonicalJson({
      clientId: "proof-longplan-06b",
      kind: "lasso",
      target: { pageKey: "pk_lp_06_follow", documentId, revision: 1, sectionId: "stop" },
      page: { fileKind: "NOTE", page: 1, width: 1404, height: 1840 },
      rect: { x: 140, y: 260, width: 420, height: 540 },
      text: "Page on-call immediately when sync errors exceed 1%",
    }),
  );
  form06b.set("image", new Blob([lassoArrow], { type: "image/png" }), "lasso.png");

  const note06b = yield* postPrompt(form06b);

  const form11 = new FormData();

  form11.set(
    "meta",
    canonicalJson({
      clientId: "proof-longplan-11",
      kind: "lasso",
      target: { pageKey: "pk_lp_11", documentId, revision: 1, sectionId: "owner" },
      page: { fileKind: "NOTE", page: 0, width: 1404, height: 1840 },
      rect: { x: 80, y: 460, width: 620, height: 220 },
    }),
  );
  form11.set("image", new Blob([lassoArrow], { type: "image/png" }), "lasso11.png");
  form11.set("page", new Blob([marked11], { type: "image/png" }), "11.png");

  const note11 = yield* postPrompt(form11);

  yield* callTool(
    "manual_update",
    {
      documentId,
      baseRevision: 1,
      title: v2Doc.title,
      sections: v2Doc.sections,
      resolves: [note02.prompt.id, note06a.prompt.id, note06b.prompt.id, note11.prompt.id],
      note: "Applied Nomad launch-plan review notes",
    },
    PublishData,
  );

  const pdfLinks = yield* callTool(
    "manual_export",
    { documentId, revision: 1, format: "pdf" },
    PdfExportData,
  );

  const archiveLink = yield* callTool(
    "manual_export",
    { documentId, format: "archive" },
    ArchiveExportData,
  );

  const cleanBytes = yield* downloadBytes(pdfLinks.files.clean.url);
  const annotBytes = yield* downloadBytes(pdfLinks.files.annotated.url);
  const archiveBytes = yield* downloadBytes(archiveLink.file.url);

  const cleanPath = path.join(outDir, "clean.pdf");
  const annotPath = path.join(outDir, "annotated.pdf");
  const archivePath = path.join(outDir, "document-archive.zip");

  yield* fs.writeFile(cleanPath, cleanBytes);
  yield* fs.writeFile(annotPath, annotBytes);
  yield* fs.writeFile(archivePath, archiveBytes);

  const cleanPdf = yield* Effect.acquireRelease(readPdfIndependent(cleanBytes), (pdf) => pdf.close);

  const annotPdf = yield* Effect.acquireRelease(readPdfIndependent(annotBytes), (pdf) => pdf.close);

  const zip = readZipIndependent(archiveBytes);

  assert.equal(cleanPdf.pageCount, 12);
  assert.equal(annotPdf.pageCount, 13);

  const cleanPage2 = yield* Effect.fromOption(Arr.get(cleanPdf.pages, 1)).pipe(
    Effect.mapError((cause) => ProofError.make({ message: "clean PDF missing page 2", cause })),
  );

  const cleanPage2Img = yield* Effect.fromOption(Arr.get(cleanPage2.images, 0)).pipe(
    Effect.mapError((cause) =>
      ProofError.make({ message: "clean PDF page 2 has no image", cause }),
    ),
  );

  const pixelDiff = yield* Effect.fromOption(
    maxPixelDiffAgainstPng(cleanPage2Img, v1RolloutPng),
  ).pipe(
    Effect.mapError((cause) =>
      ProofError.make({ message: "clean PDF page 2 size mismatch", cause }),
    ),
  );

  assert.deepEqual(pixelDiff, { maxDiff: 0, diffCount: 0 });
  assert.ok(Str.includes("Who gets access?")(cleanPage2.text));

  const annotPage2 = yield* Effect.fromOption(Arr.get(annotPdf.pages, 1)).pipe(
    Effect.mapError((cause) => ProofError.make({ message: "annotated PDF missing page 2", cause })),
  );

  const annotPage6 = yield* Effect.fromOption(Arr.get(annotPdf.pages, 5)).pipe(
    Effect.mapError((cause) => ProofError.make({ message: "annotated PDF missing page 6", cause })),
  );

  const annotPage7 = yield* Effect.fromOption(Arr.get(annotPdf.pages, 6)).pipe(
    Effect.mapError((cause) => ProofError.make({ message: "annotated PDF missing page 7", cause })),
  );

  const annotPage12 = yield* Effect.fromOption(Arr.get(annotPdf.pages, 11)).pipe(
    Effect.mapError((cause) =>
      ProofError.make({ message: "annotated PDF missing page 12", cause }),
    ),
  );

  assert.ok(Str.includes("Who gets access?")(annotPage2.text));
  assert.ok(Str.includes("When do we pause?")(annotPage6.text));
  assert.ok(Str.includes("Page on-call immediately")(annotPage7.text));
  assert.ok(Str.includes("Who makes the call?")(annotPage12.text));
  assert.equal(zip.get(`notes/${note02.prompt.id}/ink.json`)?.bytes.toString("utf8"), rawInk02);
  assert.equal(zip.get(`notes/${note06a.prompt.id}/ink.json`)?.bytes.toString("utf8"), rawInk06);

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
