import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Str from "effect/String";
import { NOMAD_WIDTH_PT } from "manual/src/files/pdf.ts";
import { maxPixelDiffAgainstPng, readPdfIndependent } from "manual/test/fixtures/pdfRead.ts";
import { Canvas, locusWireframePng, moveTotalUpArrowPng } from "manual/test/fixtures/synth.ts";
import { GLYPH_SECTION } from "manual/test/fixtures/textInk.ts";
import { readZipIndependent } from "manual/test/fixtures/zipRead.ts";

import {
  call,
  decoded,
  deviceGet,
  mcpClient,
  operator,
  pageNote,
  provisioned,
  sendNote,
} from "./fixtures/clients.ts";
import { run, runningStack, stateDirectory } from "./fixtures/stack.ts";

const PromptSent = Schema.Struct({
  prompt: Schema.Struct({ id: Schema.String, sessionId: Schema.String }),
});

const Published = Schema.Struct({ documentId: Schema.String, revision: Schema.Finite });

const ExportPdfResult = Schema.Struct({
  documentId: Schema.String,
  revision: Schema.Finite,
  format: Schema.Literal("pdf"),
  sections: Schema.Finite,
  notesOnRevision: Schema.Finite,
  expiresAt: Schema.String,
  files: Schema.Struct({
    clean: Schema.Struct({ url: Schema.String, filename: Schema.String }),
    annotated: Schema.Struct({ url: Schema.String, filename: Schema.String }),
  }),
});

const ExportArchiveResult = Schema.Struct({
  documentId: Schema.String,
  revisions: Schema.Array(Schema.Finite),
  format: Schema.Literal("archive"),
  file: Schema.Struct({ url: Schema.String, filename: Schema.String }),
});

const BackupResult = Schema.Struct({
  format: Schema.Literal("manual-workspace-backup"),
  version: Schema.Literal(1),
  counts: Schema.Struct({
    documents: Schema.Finite,
    revisions: Schema.Finite,
    prompts: Schema.Finite,
    blobs: Schema.Finite,
    ink: Schema.Finite,
  }),
  file: Schema.Struct({ url: Schema.String, filename: Schema.String }),
});

const RestoreLinkResult = Schema.Struct({
  oneTime: Schema.Literal(true),
  upload: Schema.Struct({ url: Schema.String, method: Schema.Literal("PUT") }),
});

const RestoreErrorResult = Schema.Struct({ error: Schema.String });

const TokenIssued = Schema.Struct({ id: Schema.String, token: Schema.String });

const DocumentDetail = Schema.Struct({
  document: Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    latestRevision: Schema.Finite,
    revisions: Schema.Array(Schema.Struct({ revision: Schema.Finite })),
  }),
});

const PromptDetail = Schema.Struct({
  prompt: Schema.Struct({
    id: Schema.String,
    status: Schema.String,
    resolvedRevision: Schema.NullOr(Schema.Finite),
  }),
});

const swapSpaceSuffix = (linkUrl: string, otherSpace: string): string => {
  const url = new URL(linkUrl);
  const parts = Str.split(".")(url.pathname);
  const head = Arr.join(parts.slice(0, -1), ".");

  url.pathname = `${head}.${otherSpace}`;

  return url.toString();
};

const httpGet = (url: string) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.execute(HttpClientRequest.get(url));
    const buffer = yield* response.arrayBuffer;

    return {
      status: response.status,
      headers: response.headers,
      bytes: new Uint8Array(buffer),
    };
  });

const httpPutBytes = (url: string, body: Uint8Array) =>
  Effect.gen(function* () {
    const req = HttpClientRequest.bodyUint8Array(
      HttpClientRequest.put(url),
      body,
      "application/zip",
    );

    const response = yield* HttpClient.execute(req);
    const buffer = yield* response.arrayBuffer;

    return {
      status: response.status,
      headers: response.headers,
      bytes: new Uint8Array(buffer),
    };
  });

describe("Manual Cloud files, export, backup and restore on workerd", () => {
  it("exports PDFs and archive, enforces link routing and revocation, and restores one workspace into another byte for byte", () =>
    run(
      Effect.gen(function* () {
        const directory = yield* stateDirectory;
        const url = yield* runningStack(directory);
        const spaceA = yield* provisioned(url, "Workspace A");
        const spaceB = yield* provisioned(url, "Workspace B");

        const clientA = yield* mcpClient(url, spaceA.agent);
        const clientB = yield* mcpClient(url, spaceB.agent);

        const rawInk =
          '{"z": 1,  "coordSpace": "android_px",  "marker": "exact-bytes", "strokes": [[[12.5, 24], [48, 96]]]}';

        // 1) Create session + document v1 & v2 + multiple notes in Workspace A.
        const blankPage = locusWireframePng();

        const sent1 = yield* sendNote(url, spaceA.device, {
          meta: pageNote("cloud-page-0001"),
          image: blankPage,
        });

        const first = (yield* decoded(sent1, PromptSent)).prompt;

        const pub = yield* call(
          clientA,
          "manual_publish",
          {
            sessionId: first.sessionId,
            title: "Spese di più città",
            sections: [
              GLYPH_SECTION,
              {
                id: "note",
                title: "Nota",
                body: `Il totale è giù:\n\n![nota](annotation:${first.id})`,
              },
              {
                id: "clean-only",
                title: "Senza note",
                body: "Resta nel PDF annotato senza modifiche.",
              },
            ],
            resolves: [first.id],
          },
          Published,
        );

        const { documentId } = pub.data;

        const v1GlyphPng = (yield* deviceGet(
          url,
          spaceA.device,
          `/documents/${documentId}/revisions/1/sections/glyphs.png`,
        )).bytes;

        const v1NotePng = (yield* deviceGet(
          url,
          spaceA.device,
          `/documents/${documentId}/revisions/1/sections/note.png`,
        )).bytes;

        const v1CleanOnlyPng = (yield* deviceGet(
          url,
          spaceA.device,
          `/documents/${documentId}/revisions/1/sections/clean-only.png`,
        )).bytes;

        const fullCanvas = new Canvas(1404, 1872);

        fullCanvas.rect(80, 90, 420, 180, 4);
        fullCanvas.arrow(200, 450, 200, 160, 4);
        const fullPagePng = fullCanvas.png();
        const lassoPng = moveTotalUpArrowPng();

        const sent2 = yield* sendNote(url, spaceA.device, {
          meta: {
            clientId: "cloud-lasso-0002",
            kind: "lasso",
            target: { pageKey: "pk_doc_glyphs", documentId, revision: 1, sectionId: "glyphs" },
            page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
            rect: { x: 80, y: 90, width: 420, height: 180 },
          },
          image: lassoPng,
          page: fullPagePng,
          ink: rawInk,
        });

        const second = (yield* decoded(sent2, PromptSent)).prompt;

        const sent3 = yield* sendNote(url, spaceA.device, {
          meta: {
            clientId: "cloud-lasso-0003",
            kind: "lasso",
            target: { pageKey: "pk_doc_note", documentId, revision: 1, sectionId: "note" },
            page: { fileKind: "NOTE", page: 1, width: 1404, height: 1872 },
            rect: { x: 100, y: 200, width: 400, height: 520 },
            text: "Sposta il totale",
          },
          image: lassoPng,
        });

        const third = (yield* decoded(sent3, PromptSent)).prompt;

        const upd = yield* call(
          clientA,
          "manual_update",
          {
            documentId,
            baseRevision: 1,
            sections: [
              GLYPH_SECTION,
              { id: "note", title: "Nota v2", body: "Totale spostato in alto." },
              { id: "clean-only", title: "Senza note", body: "Resta invariata." },
            ],
            resolves: [second.id],
            note: "Revised after Nomad marks",
          },
          Published,
        );

        assert.equal(upd.data.revision, 2);

        const v2NotePng = (yield* deviceGet(
          url,
          spaceA.device,
          `/documents/${documentId}/revisions/2/sections/note.png`,
        )).bytes;

        // 2) Export clean + annotated PDFs for v1 and verify with independent pdfjs.
        const pdfExport = yield* call(
          clientA,
          "manual_export",
          { documentId, revision: 1, format: "pdf" },
          ExportPdfResult,
        );

        const cleanRes = yield* httpGet(pdfExport.data.files.clean.url);

        assert.equal(cleanRes.status, 200);
        assert.equal(cleanRes.headers["content-type"], "application/pdf");
        assert.match(cleanRes.headers["content-disposition"] ?? "", /^attachment; filename="/u);
        assert.equal(cleanRes.headers["cache-control"], "no-store");
        assert.equal(cleanRes.headers["referrer-policy"], "no-referrer");
        assert.equal(cleanRes.headers["x-content-type-options"], "nosniff");

        const annotRes = yield* httpGet(pdfExport.data.files.annotated.url);

        assert.equal(annotRes.status, 200);

        const cleanPdf = yield* Effect.acquireRelease(
          readPdfIndependent(cleanRes.bytes),
          (pdf) => pdf.close,
        );

        const annotPdf = yield* Effect.acquireRelease(
          readPdfIndependent(annotRes.bytes),
          (pdf) => pdf.close,
        );

        assert.equal(cleanPdf.pageCount, 3);
        assert.equal(cleanPdf.title, "Spese di più città");
        assert.equal(cleanPdf.subject, "Revision 1");

        const cp0 = Option.getOrThrow(Arr.get(cleanPdf.pages, 0));
        const cp1 = Option.getOrThrow(Arr.get(cleanPdf.pages, 1));

        assert.ok(Math.abs(cp0.widthPt - NOMAD_WIDTH_PT) < 0.05);
        assert.ok(Str.includes("Perché costa 5 €")(cp0.text));
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(cp0.images, 0)), v1GlyphPng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(cp1.images, 0)), v1NotePng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );

        assert.equal(annotPdf.pageCount, 4);

        const ap0 = Option.getOrThrow(Arr.get(annotPdf.pages, 0));
        const ap2 = Option.getOrThrow(Arr.get(annotPdf.pages, 2));
        const ap3 = Option.getOrThrow(Arr.get(annotPdf.pages, 3));

        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(ap0.images, 0)), fullPagePng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );
        assert.ok(Str.includes("Sposta il totale")(ap2.text));
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(ap2.images, 0)), lassoPng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );
        assert.deepEqual(
          Option.getOrThrow(
            maxPixelDiffAgainstPng(Option.getOrThrow(Arr.get(ap3.images, 0)), v1CleanOnlyPng),
          ),
          { maxDiff: 0, diffCount: 0 },
        );

        // 3) Export document archive and verify entries + raw ink JSON byte for byte.
        const archiveExport = yield* call(
          clientA,
          "manual_export",
          { documentId, format: "archive" },
          ExportArchiveResult,
        );

        const archiveRes = yield* httpGet(archiveExport.data.file.url);

        assert.equal(archiveRes.status, 200);
        const archiveZip = readZipIndependent(archiveRes.bytes);

        assert.equal(
          archiveZip.get(`notes/${second.id}/ink.json`)?.bytes.toString("utf8"),
          rawInk,
          "cloud archive keeps ink JSON byte for byte",
        );
        assert.deepEqual(
          archiveZip.get("revisions/r1/sections/glyphs.png")?.bytes,
          Buffer.from(v1GlyphPng),
        );
        assert.deepEqual(
          archiveZip.get("revisions/r2/sections/note.png")?.bytes,
          Buffer.from(v2NotePng),
        );

        // 4) Foreign workspace link & revoked credential checks on real workerd.
        const foreignUrl = swapSpaceSuffix(pdfExport.data.files.clean.url, spaceB.space);
        const foreignRes = yield* httpGet(foreignUrl);

        assert.equal(foreignRes.status, 401, "Workspace A link routed to Workspace B is rejected");

        const missingSpaceUrl = swapSpaceSuffix(pdfExport.data.files.clean.url, "AAAAAA");
        const missingSpaceRes = yield* httpGet(missingSpaceUrl);

        assert.equal(missingSpaceRes.status, 401);

        const issuedSecond = yield* operator(url, "POST", `/spaces/${spaceA.space}/agent-tokens`, {
          name: "temp-agent",
        });

        const tempAgent = yield* decoded(issuedSecond, TokenIssued);
        const tempClient = yield* mcpClient(url, tempAgent.token);
        const tempBackup = yield* call(tempClient, "manual_backup", {}, BackupResult);
        const beforeRevoke = yield* httpGet(tempBackup.data.file.url);

        assert.equal(beforeRevoke.status, 200);

        const revoked = yield* operator(
          url,
          "DELETE",
          `/spaces/${spaceA.space}/credentials/${tempAgent.id}`,
        );

        assert.equal(revoked.status, 204);
        const afterRevoke = yield* httpGet(tempBackup.data.file.url);

        assert.equal(
          afterRevoke.status,
          401,
          "download link dies immediately when its issuing credential is revoked",
        );

        // 5) Workspace backup from A -> failed/corrupted restore on B -> reused link check -> clean restore into B!
        const backupA = yield* call(clientA, "manual_backup", {}, BackupResult);

        assert.equal(backupA.data.counts.documents, 1);
        assert.equal(backupA.data.counts.revisions, 2);
        assert.equal(backupA.data.counts.prompts, 3);
        assert.equal(backupA.data.counts.ink, 1);

        const backupRes = yield* httpGet(backupA.data.file.url);

        assert.equal(backupRes.status, 200);
        const backupBytes = backupRes.bytes;

        const badRestore = yield* call(clientB, "manual_restore", {}, RestoreLinkResult);

        const badUpload = yield* httpPutBytes(
          badRestore.data.upload.url,
          backupBytes.subarray(0, 128),
        );

        assert.equal(badUpload.status, 400);

        const reusedBad = yield* httpPutBytes(badRestore.data.upload.url, backupBytes);

        assert.equal(reusedBad.status, 401);

        const restoreB = yield* call(clientB, "manual_restore", {}, RestoreLinkResult);

        const foreignRestore = yield* httpPutBytes(
          swapSpaceSuffix(restoreB.data.upload.url, spaceA.space),
          backupBytes,
        );

        assert.equal(foreignRestore.status, 401);

        const okRestore = yield* httpPutBytes(restoreB.data.upload.url, backupBytes);

        assert.equal(okRestore.status, 200);
        assert.equal(okRestore.headers["referrer-policy"], "no-referrer");

        const reusedOk = yield* httpPutBytes(restoreB.data.upload.url, backupBytes);

        assert.equal(reusedOk.status, 401);

        const refusedAgain = yield* call(clientB, "manual_restore", {}, RestoreErrorResult);

        assert.equal(refusedAgain.data.error, "workspace_not_empty");

        // 6) Byte-for-byte verification on Workspace B!
        const docBAnswer = yield* deviceGet(url, spaceB.device, `/documents/${documentId}`);
        const docB = yield* decoded(docBAnswer, DocumentDetail);

        assert.equal(docB.document.id, documentId);
        assert.equal(docB.document.title, "Spese di più città");
        assert.equal(docB.document.latestRevision, 2);
        assert.equal(docB.document.revisions.length, 2);

        const bV1Glyph = (yield* deviceGet(
          url,
          spaceB.device,
          `/documents/${documentId}/revisions/1/sections/glyphs.png`,
        )).bytes;

        const bV1Note = (yield* deviceGet(
          url,
          spaceB.device,
          `/documents/${documentId}/revisions/1/sections/note.png`,
        )).bytes;

        const bV2Note = (yield* deviceGet(
          url,
          spaceB.device,
          `/documents/${documentId}/revisions/2/sections/note.png`,
        )).bytes;

        assert.deepEqual(
          Buffer.from(bV1Glyph),
          Buffer.from(v1GlyphPng),
          "v1 glyphs PNG byte-identical",
        );
        assert.deepEqual(
          Buffer.from(bV1Note),
          Buffer.from(v1NotePng),
          "v1 note PNG byte-identical",
        );
        assert.deepEqual(
          Buffer.from(bV2Note),
          Buffer.from(v2NotePng),
          "v2 note PNG byte-identical",
        );

        const p2BAnswer = yield* deviceGet(url, spaceB.device, `/prompts/${second.id}`);
        const p2B = yield* decoded(p2BAnswer, PromptDetail);

        const p3BAnswer = yield* deviceGet(url, spaceB.device, `/prompts/${third.id}`);
        const p3B = yield* decoded(p3BAnswer, PromptDetail);

        assert.equal(p2B.prompt.status, "resolved");
        assert.equal(p2B.prompt.resolvedRevision, 2);
        assert.equal(p3B.prompt.status, "queued");

        const p2ImgB = (yield* deviceGet(url, spaceB.device, `/prompts/${second.id}/image`)).bytes;
        const p2PageB = (yield* deviceGet(url, spaceB.device, `/prompts/${second.id}/page`)).bytes;

        assert.deepEqual(Buffer.from(p2ImgB), Buffer.from(lassoPng));
        assert.deepEqual(Buffer.from(p2PageB), Buffer.from(fullPagePng));

        const archiveB = yield* call(
          clientB,
          "manual_export",
          { documentId, format: "archive" },
          ExportArchiveResult,
        );

        const archiveBRes = yield* httpGet(archiveB.data.file.url);
        const archiveBZip = readZipIndependent(archiveBRes.bytes);

        assert.equal(
          archiveBZip.get(`notes/${second.id}/ink.json`)?.bytes.toString("utf8"),
          rawInk,
          "original ink JSON survives backup + restore on workerd byte for byte",
        );
      }),
    ));
});
