import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Resvg } from "@resvg/resvg-js";
import { Clock, Effect, FileSystem, Layer, Option } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { ManualApi } from "../src/api/handler.ts";
import { ServiceLayer } from "../src/api/layer.ts";
import { Blobs, uploadedImage } from "../src/core/blobs.ts";
import { ManualConfig } from "../src/core/config.ts";
import { Database } from "../src/core/db.ts";
import { DispatchSettings } from "../src/core/dispatcher.ts";
import { NoHost, ThreadBinder, ThreadWaker } from "../src/core/host.ts";
import { canonicalJson } from "../src/core/ids.ts";
import { jsonText } from "../src/core/json.ts";
import { Repository } from "../src/core/store.ts";
import { nodeDatabaseLayer } from "../src/db.ts";
import { DocumentExporter } from "../src/files/export.ts";
import { FileLinkRouter } from "../src/files/links.ts";
import { streamPdf, type PdfPageSpec } from "../src/files/pdf.ts";
import { streamZip, type ZipWriteEntry } from "../src/files/zip.ts";
import { WebhookEvents } from "../src/mcp/events.ts";
import { SetupEnvironment } from "../src/onboarding/mcp.ts";
import { Rasterizer } from "../src/render/rasterizer.ts";
import { layoutSection } from "../src/render/render.ts";
import { readPdfIndependent } from "./fixtures/pdfRead.ts";
import { bearer, credentials, inWorker, send, workerHost } from "./fixtures/worker.ts";

/**
 * Downloads are made as the client reads them: a paused reader stops the reads from storage, and a
 * cancelled one ends them. Each source counts how often it was asked for more.
 */

const ENTRIES = 200;

const KIB = 1024;

/** A source of `total` items that counts its pulls and notices a cancel. */
const counted = <A>(total: number, make: (index: number) => A) => {
  const seen = { pulls: 0, cancelled: false };

  const stream = new ReadableStream<A>(
    {
      pull: (controller) => {
        if (seen.pulls === total) return controller.close();

        controller.enqueue(make(seen.pulls));
        seen.pulls += 1;
      },
      cancel: () => {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );

  return { stream, seen };
};

/** Time for every pending read to run, if anything still drives them. */
const settle = Effect.sleep("50 millis");

const png = new Resvg(
  `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="32"/></svg>`,
)
  .render()
  .asPng();

const sectionPng = new Resvg(
  `<svg xmlns="http://www.w3.org/2000/svg" width="1404" height="1872"><rect width="1404" height="1872" fill="#fff"/></svg>`,
)
  .render()
  .asPng();

describe("downloads follow the reader", () => {
  it("reads ZIP entries only as the archive is read, and stops on cancel", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const source = counted<ZipWriteEntry>(ENTRIES, (index) => ({
          path: `blobs/${index}.png`,
          bytes: new Uint8Array(64 * KIB),
        }));

        const archive = streamZip(source.stream);
        const reader = archive.getReader();
        const first = yield* Effect.promise(() => reader.read());

        assert.equal(first.done, false);
        yield* settle;
        assert.ok(source.seen.pulls <= 2, `${source.seen.pulls} entries read for one chunk`);

        yield* Effect.promise(() => reader.cancel("client gone"));
        yield* settle;
        const pulls = source.seen.pulls;

        yield* settle;
        assert.deepEqual([source.seen.cancelled, source.seen.pulls], [true, pulls]);
      }),
    ));

  it("reads a streamed ZIP entry only as the archive is read, and cancels it", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const inner = counted(ENTRIES, () => new Uint8Array(64 * KIB));

        const entries = counted<ZipWriteEntry>(1, () => ({
          path: "documents/long.pdf",
          stream: inner.stream,
        }));

        const reader = streamZip(entries.stream).getReader();

        yield* Effect.promise(() => reader.read());
        yield* settle;
        assert.ok(inner.seen.pulls <= 3, `${inner.seen.pulls} chunks read for one`);

        yield* Effect.promise(() => reader.cancel("client gone"));
        yield* settle;
        assert.equal(inner.seen.cancelled, true);
      }),
    ));

  it("renders PDF pages only as the document is read, and stops on cancel", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const source = counted<PdfPageSpec>(ENTRIES, () => ({ kind: "image", png }));

        const document = streamPdf(
          { title: "Pages", subject: "Revision 1", keywords: "", createdAtMs: 0 },
          source.stream,
        );

        const reader = document.getReader();
        const next = yield* Effect.promise(() => reader.read());

        assert.equal(next.done, false);
        yield* settle;
        assert.ok(source.seen.pulls <= 2, `${source.seen.pulls} pages read for one chunk`);

        yield* Effect.promise(() => reader.cancel("client gone"));
        yield* settle;
        const pulls = source.seen.pulls;

        yield* settle;
        assert.deepEqual([source.seen.cancelled, source.seen.pulls], [true, pulls]);
      }),
    ));

  it("reads archive revision sources lazily instead of loading whole histories upfront", () => {
    const host = workerHost();
    const REVISIONS = 48;
    let sourceRowsRead = 0;

    const rawExec = host.storage.sql.exec.bind(host.storage.sql);

    const countedExec: typeof host.storage.sql.exec = (query, ...bindings) => {
      const cursor = rawExec(query, ...bindings);

      if (
        Str.includes("FROM revisions")(query) &&
        (Str.includes("SELECT *")(query) || Str.includes("source_json")(query))
      ) {
        const rows = cursor.toArray();

        sourceRowsRead += rows.length;

        return {
          ...cursor,
          toArray: () => rows,
        };
      }

      return cursor;
    };

    host.storage.sql.exec = countedExec;

    return inWorker(
      Effect.gen(function* () {
        const db = yield* Database;
        const now = yield* Clock.currentTimeMillis;

        db.run(
          "INSERT INTO sessions (id, project_key, title, created_by, created_at, updated_at) VALUES ('ses_hist', 'locus', 'History', 'agent', ?, ?)",
          now,
          now,
        );
        db.run(
          "INSERT INTO documents (id, session_id, title, latest_revision, created_at, updated_at) VALUES ('doc_hist', 'ses_hist', 'History', ?, ?, ?)",
          REVISIONS,
          now,
          now,
        );

        for (const rev of Arr.range(1, REVISIONS)) {
          const sourceJson = canonicalJson({
            title: `History ${rev}`,
            sections: [
              { id: "s1", title: "Section 1", body: `${rev} ${Str.repeat(200)("lorem ipsum ")}` },
            ],
          });

          db.run(
            `INSERT INTO revisions (document_id, revision, base_revision, source_json, note, resolves_json, merged, created_at)
             VALUES ('doc_hist', ?, NULL, ?, NULL, '[]', 0, ?)`,
            rev,
            sourceJson,
            now,
          );
        }

        sourceRowsRead = 0;

        const exporter = yield* DocumentExporter;
        const stream = yield* exporter.archiveStream("doc_hist");
        const reader = stream.getReader();

        yield* settle;
        assert.ok(
          sourceRowsRead <= 1,
          `expected <= 1 revision source read while paused, got ${sourceRowsRead}`,
        );

        const first = yield* Effect.promise(() => reader.read());

        assert.equal(first.done, false);
        yield* settle;
        assert.ok(
          sourceRowsRead <= 1,
          `expected <= 1 revision source read after first chunk, got ${sourceRowsRead}`,
        );

        yield* Effect.promise(() => reader.cancel("client gone"));
        yield* settle;
        const afterCancel = sourceRowsRead;

        yield* settle;
        assert.equal(sourceRowsRead, afterCancel);
      }),
      host,
    );
  });

  it("fetches annotated-PDF supplemental captures lazily instead of all before page 1", () => {
    const host = workerHost();

    return inWorker(
      Effect.gen(function* () {
        const { device } = yield* credentials;
        const store = yield* Repository;
        const blobs = yield* Blobs;
        const doc = store.listDocuments()[0];

        assert.ok(doc !== undefined);

        const baseImage = new Resvg(
          '<svg xmlns="http://www.w3.org/2000/svg" width="1404" height="700"><rect width="1000" height="500" fill="#222"/></svg>',
        )
          .render()
          .asPng();

        const cached = yield* blobs.stage(
          uploadedImage({ bytes: baseImage, width: 1404, height: 700 }),
        );

        store.putRender(doc.id, 1, "try-it", cached);

        const capturePng = new Resvg(
          '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"><rect width="200" height="200" fill="#444"/></svg>',
        )
          .render()
          .asPng();

        for (const index of Arr.range(0, 23)) {
          const form = new FormData();

          const meta = yield* jsonText({
            clientId: `capture-${Str.padStart(3, "0")(String(index))}`,
            kind: "page",
            target: { pageKey: "pk1", documentId: doc.id, revision: 1, sectionId: "try-it" },
            page: { fileKind: "NOTE", page: 1, width: 1024, height: 1024 },
          });

          form.set("meta", meta);
          form.set("image", new Blob([capturePng], { type: "image/png" }), "page.png");

          const response = yield* send("/v1/device/prompts", {
            method: "POST",
            headers: bearer(device),
            body: form,
          });

          assert.equal(response.status, 202);
        }

        const exporter = yield* DocumentExporter;
        const getsBefore = host.bucket.calls.get;
        const stream = yield* exporter.pdfStream(doc.id, 1, "annotated");
        const reader = stream.getReader();

        for (let step = 0; step < 15 && host.bucket.calls.get - getsBefore < 1; step += 1) {
          yield* Effect.promise(() => reader.read());
        }

        yield* settle;
        const readsForPageOne = host.bucket.calls.get - getsBefore;

        assert.ok(
          readsForPageOne >= 1 && readsForPageOne <= 2,
          `expected 1..2 bucket reads for first page, got ${readsForPageOne}`,
        );

        yield* Effect.promise(() => reader.cancel("client gone"));
        yield* settle;
        const readsAfterCancel = host.bucket.calls.get - getsBefore;

        yield* settle;
        assert.equal(host.bucket.calls.get - getsBefore, readsAfterCancel);

        // A full read still emits all 25 pages (base section + 24 supplemental captures).
        const fullStream = yield* exporter.pdfStream(doc.id, 1, "annotated");
        const fullBytes = yield* Effect.promise(() => new Response(fullStream).bytes());
        const pdf = yield* Effect.acquireRelease(readPdfIndependent(fullBytes), (d) => d.close);

        assert.equal(pdf.pageCount, 25);
      }).pipe(Effect.scoped),
      host,
    );
  });

  it("streams review.pdf on demand once its review file record exists, and stops rendering on cancel", () => {
    const SECTIONS = 24;
    let rendered = 0;

    const database = Layer.unwrap(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "manual-review-bp-" });

        return nodeDatabaseLayer(dir);
      }),
    );

    const platform = Layer.mergeAll(
      database,
      Layer.succeed(ManualConfig, {
        publicBaseUrl: Option.none(),
        projects: [{ key: "locus", label: "Locus", hostProject: Option.none() }],
      }),
      Layer.succeed(DispatchSettings, { intervalMs: 0, staleDispatchMs: 0 }),
      Layer.succeed(ThreadWaker, NoHost),
      Layer.succeed(ThreadBinder, NoHost),
      FileLinkRouter.localLayer,
      SetupEnvironment.localLayer({ publicBaseUrl: Option.none(), pluginUrl: Option.none() }),
      WebhookEvents.disabledLayer,
      Blobs.inlineLayer,
      Layer.succeed(Rasterizer, {
        sectionPng: () =>
          Effect.gen(function* () {
            rendered += 1;
            yield* Effect.sleep("5 millis");

            return sectionPng;
          }),
        sectionLayout: (input) => layoutSection(input, "monospace"),
      }),
    ).pipe(Layer.provide(NodeServices.layer));

    const services = ManualApi.layer.pipe(
      Layer.provideMerge(ServiceLayer),
      Layer.provideMerge(platform),
    );

    return Effect.gen(function* () {
      const store = yield* Repository;
      const api = yield* ManualApi;
      const { code } = store.createPairingCode();
      const paired = store.redeemPairingCode(code, "Nomad");

      const published = store.publish({
        binding: { projectKey: "locus", threadId: null, agentId: "agent" },
        title: "Backpressure Plan",
        sections: Arr.makeBy(SECTIONS, (index) => ({
          id: `sec-${index + 1}`,
          title: `Section ${index + 1}`,
          body: `Body of section ${index + 1}.`,
        })),
        resolves: [],
        note: null,
      });

      store.reviews.recordFile(published.documentId, 1, {
        sha256: Str.repeat(64)("a"),
        byteLength: 1024,
        pageWidth: 1404,
        pageHeight: 1872,
        pages: Arr.makeBy(SECTIONS, (index) => ({
          page: index,
          sectionId: `sec-${index + 1}`,
          sectionTitle: `Section ${index + 1}`,
          sectionPage: 0,
          sectionPages: 1,
          sourceTop: 0,
          sourceHeight: 1872,
          pageTop: 0,
        })),
      });

      const response = yield* api.handle(
        new Request(
          `https://manual.example/v1/device/documents/${published.documentId}/revisions/1/review.pdf`,
          { headers: { authorization: `Bearer ${paired.token}` } },
        ),
      );

      assert.equal(response.status, 200);
      assert.ok(response.body !== null);

      const reader = response.body.getReader();

      // Pull until at least one page has been rendered and emitted, then pause as a slow reader.
      while (rendered === 0) {
        const chunk = yield* Effect.promise(() => reader.read());

        assert.equal(chunk.done, false);
      }

      yield* Effect.sleep("100 millis");
      assert.ok(
        rendered <= 3,
        `expected slow reader to hold backpressure, but ${rendered}/${SECTIONS} sections rendered`,
      );

      yield* Effect.promise(() => reader.cancel("client gone"));
      yield* Effect.sleep("100 millis");
      const afterCancel = rendered;

      yield* Effect.sleep("100 millis");
      assert.equal(rendered, afterCancel, "rendering continued after cancel");
      assert.ok(rendered < SECTIONS, `expected cancel to stop before all ${SECTIONS} sections`);
    }).pipe(Effect.scoped, Effect.provide(services), Effect.runPromise);
  });
});
