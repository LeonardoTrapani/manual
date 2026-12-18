import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Effect, Option, Result, Schema, type Scope, Stream } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Str from "effect/String";

import { sha256 } from "../src/core/ids.ts";
import { releaseUnread, settle } from "../src/api/web.ts";
import { PdfFiles } from "../src/files/pdfFiles.ts";
import { LIMITS } from "../src/protocol/device.ts";
import { multipartFile, pdfScanner } from "../src/files/pdfIntake.ts";
import { pdfJsPageCount } from "./fixtures/pdfRead.ts";
import { rawPdf, type SyntheticPdf, syntheticPdf } from "./fixtures/pdfs.ts";
import { inWorker } from "./fixtures/worker.ts";
import { startHarness, tool, type Harness } from "./helpers.ts";

/**
 * A PDF is the normal Manual document: the agent asks for a one-time link, sends the file's bytes
 * (or the user picks it on the link's page), and the tablet gets those bytes back unchanged.
 */

const MIB = 1024 * 1024;

const UploadLink = Schema.Struct({
  becomes: Schema.Struct({ title: Schema.String, revision: Schema.Int }),
  expiresAt: Schema.String,
  upload: Schema.Struct({ url: Schema.String, method: Schema.Literal("PUT") }),
  picker: Schema.Struct({ url: Schema.String }),
});

const Uploaded = Schema.Struct({
  documentId: Schema.String,
  sessionId: Schema.String,
  title: Schema.String,
  revision: Schema.Int,
  sha256: Schema.String,
  byteLength: Schema.Int,
  pageCount: Schema.NullOr(Schema.Int),
});

const Refusal = Schema.Struct({ error: Schema.Struct({ code: Schema.String }) });

const RestoreLink = Schema.Struct({ upload: Schema.Struct({ url: Schema.String }) });

const ToolRefusal = Schema.Struct({ error: Schema.String });

const PdfReviewFile = Schema.Struct({
  reviewFile: Schema.Struct({
    kind: Schema.Literal("pdf"),
    documentId: Schema.String,
    revision: Schema.Int,
    latestRevision: Schema.Int,
    sha256: Schema.String,
    byteLength: Schema.Int,
    pageCount: Schema.NullOr(Schema.Int),
    filename: Schema.String,
    pages: Schema.Array(Schema.Unknown),
    pdf: Schema.String,
  }),
});

const Documents = Schema.Struct({
  documents: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })),
});

const Exported = Schema.Struct({
  file: Schema.Struct({ url: Schema.String, sha256: Schema.String }),
});

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly bytes: Uint8Array;
}

const send = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.execute(request);
    const bytes = yield* response.arrayBuffer;

    return {
      status: response.status,
      headers: new Headers(response.headers),
      bytes: new Uint8Array(bytes),
    } satisfies Answer;
  });

const put = (url: string, body: Uint8Array, contentType = "application/pdf") =>
  send(HttpClientRequest.bodyUint8Array(HttpClientRequest.put(url), body, contentType));

const textOf = (answer: Answer) => new TextDecoder().decode(answer.bytes);

const decoded = <S extends Schema.Decoder<unknown>>(
  schema: S & Schema.Decoder<S["Type"], never>,
  answer: Answer,
) => Schema.decodeEffect(Schema.fromJsonString(schema))(textOf(answer));

const codeOf = (answer: Answer) =>
  Effect.map(decoded(Refusal, answer), ({ error }) => [answer.status, error.code] as const);

const samePdf = (left: Uint8Array, right: Uint8Array) =>
  left.byteLength === right.byteLength && sha256(left) === sha256(right);

describe("PDF documents handed over by link", () => {
  let h: Harness;

  beforeEach(() =>
    startHarness({}).then((started) => {
      h = started;
    }),
  );

  afterEach(() => h.close());

  const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient>) =>
    program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.runPromise);

  const called = (name: string, args: Readonly<Record<string, Schema.Json>>) =>
    Effect.promise(() => tool(h, name, args));

  const linkFor = (args: Readonly<Record<string, Schema.Json>>) =>
    Effect.flatMap(called("manual_upload_pdf", args), ({ data }) =>
      Schema.decodeUnknownEffect(UploadLink)(data),
    );

  const asTablet = (path: string) =>
    send(
      HttpClientRequest.get(`${h.url}${path}`).pipe(HttpClientRequest.bearerToken(h.deviceToken)),
    );

  it("takes a 5 MiB PDF by raw PUT, gives the tablet the same bytes, and keeps v1 after v2", () =>
    run(
      Effect.gen(function* () {
        const v1 = syntheticPdf({ pages: 7, minBytes: 5 * MIB, seed: 1 });
        const link = yield* linkFor({ title: "Field guide", projectKey: "locus" });

        assert.deepEqual(link.becomes, { title: "Field guide", revision: 1 });
        assert.equal(link.picker.url, link.upload.url);

        const answer = yield* put(link.upload.url, v1);

        assert.equal(answer.status, 201, textOf(answer));
        assert.equal(answer.headers.get("referrer-policy"), "no-referrer");

        const first = yield* decoded(Uploaded, answer);

        assert.equal(first.revision, 1);
        assert.equal(first.pageCount, 7);
        assert.equal(first.byteLength, v1.byteLength);
        assert.equal(first.sha256, sha256(v1));
        assert.ok(v1.byteLength >= 5 * MIB);

        // Plugins that know PDFs ask for them; older ones never see one.
        const old = yield* asTablet("/v1/device/documents");
        const current = yield* asTablet("/v1/device/documents?kinds=pdf,plan");
        const listedOld = yield* decoded(Documents, old);
        const listed = yield* decoded(Documents, current);

        assert.ok(!Arr.some(listedOld.documents, ({ id }) => id === first.documentId));
        assert.ok(
          Arr.some(listed.documents, ({ id, kind }) => id === first.documentId && kind === "pdf"),
        );

        const fileAnswer = yield* asTablet(
          `/v1/device/documents/${first.documentId}/revisions/latest/review`,
        );

        const { reviewFile } = yield* decoded(PdfReviewFile, fileAnswer);

        assert.equal(reviewFile.sha256, first.sha256);
        assert.equal(reviewFile.pageCount, 7);
        assert.deepEqual(reviewFile.pages, []);
        assert.equal(reviewFile.filename, "Field guide v1.pdf");

        const original = yield* asTablet(reviewFile.pdf);

        assert.equal(original.status, 200);
        assert.equal(original.headers.get("content-type"), "application/pdf");
        assert.equal(original.headers.get("x-manual-sha256"), first.sha256);
        assert.equal(original.headers.get("etag"), `"${first.sha256}"`);
        assert.ok(samePdf(original.bytes, v1), "the tablet gets the uploaded bytes");

        // Stored in pieces of at most 4 MiB, each a blob.
        const pieces = h.app.db.sql
          .exec<{ readonly size: number }>(
            "SELECT length(b.bytes) AS size FROM pdf_chunks c JOIN blobs b ON b.id = c.blob_id WHERE c.document_id = ? ORDER BY c.part",
            first.documentId,
          )
          .toArray();

        assert.deepEqual(
          Arr.map(pieces, ({ size }) => size),
          [4 * MIB, v1.byteLength - 4 * MIB],
        );

        // v2 is a new revision; v1 stays downloadable, by the tablet and by the agent.
        const v2 = syntheticPdf({ pages: 8, seed: 2 });

        const stale = yield* called("manual_upload_pdf", {
          documentId: first.documentId,
          baseRevision: 2,
        });

        assert.equal(stale.result.isError, true);

        const next = yield* linkFor({
          documentId: first.documentId,
          baseRevision: 1,
          note: "Moved the label",
        });

        assert.deepEqual(next.becomes, { title: "Field guide", revision: 2 });

        const second = yield* Effect.flatMap(put(next.upload.url, v2), (sent) =>
          decoded(Uploaded, sent),
        );

        assert.equal(second.documentId, first.documentId);
        assert.equal(second.revision, 2);
        assert.equal(second.pageCount, 8);

        const keptV1 = yield* asTablet(
          `/v1/device/documents/${first.documentId}/revisions/1/original.pdf`,
        );

        const latest = yield* Effect.flatMap(
          asTablet(`/v1/device/documents/${first.documentId}/revisions/latest/review`),
          (sent) => decoded(PdfReviewFile, sent),
        );

        assert.ok(samePdf(keptV1.bytes, v1));
        assert.equal(latest.reviewFile.revision, 2);
        assert.equal(latest.reviewFile.sha256, sha256(v2));

        const exported = yield* Effect.flatMap(
          called("manual_export", { documentId: first.documentId, revision: 1, format: "pdf" }),
          ({ data }) => Schema.decodeUnknownEffect(Exported)(data),
        );

        const download = yield* send(HttpClientRequest.get(exported.file.url));

        assert.equal(exported.file.sha256, first.sha256);
        assert.ok(samePdf(download.bytes, v1), "the agent downloads v1 as it was");

        // A PDF document changes only by a new upload.
        const update = yield* called("manual_update", {
          documentId: first.documentId,
          baseRevision: 2,
          sections: [{ id: "a", title: "A", body: "B" }],
        });

        assert.equal(update.result.isError, true);
        assert.equal(
          (yield* Schema.decodeUnknownEffect(ToolRefusal)(update.data)).error,
          "pdf_document",
        );
      }),
    ));

  it("refuses wrong methods, bad files, used, expired, revoked and unknown links, and keeps a link after a failed upload", () =>
    run(
      Effect.gen(function* () {
        const pdf = syntheticPdf({ pages: 2 });
        const link = yield* linkFor({ title: "Refusals", projectKey: "locus" });
        const { url } = link.upload;

        const refused = yield* Effect.forEach(
          [
            send(HttpClientRequest.make("DELETE")(url)),
            put(url, new Uint8Array(0)),
            put(url, new TextEncoder().encode(`<html>${Str.repeat(2000)("x")}</html>`)),
            put(url, pdf.subarray(0, pdf.byteLength - 64)),
            put(url, syntheticPdf({ pages: 2, encrypted: true })),
            // Larger than 50 MiB without saying so: refused as soon as it is.
            send(
              HttpClientRequest.bodyStream(
                HttpClientRequest.put(url),
                Stream.concat(
                  Stream.make(new TextEncoder().encode("%PDF-1.7\n")),
                  Stream.range(1, 51).pipe(Stream.map(() => new Uint8Array(MIB))),
                ),
                { contentType: "application/pdf" },
              ),
            ),
          ],
          (answer) => Effect.flatMap(answer, codeOf),
          { concurrency: 1 },
        );

        assert.deepEqual(refused, [
          [405, "method_not_allowed"],
          [422, "pdf_empty"],
          [415, "not_a_pdf"],
          [422, "pdf_incomplete"],
          [422, "pdf_encrypted"],
          [413, "pdf_too_large"],
        ]);

        // An empty file is said plainly, as the picker says it: its code stays the same.
        const empty = yield* put(url, new Uint8Array(0));

        assert.match(
          textOf(empty),
          /"message":"This file is empty\. Choose a PDF and send it again\."/u,
        );

        // Nothing of them is stored, and the link still works.
        assert.equal(h.app.db.sql.exec("SELECT 1 FROM pdf_files").toArray().length, 0);
        assert.equal(
          h.app.db.sql.exec("SELECT 1 FROM blobs WHERE mime = 'application/pdf'").toArray().length,
          0,
        );
        assert.equal((yield* put(url, pdf)).status, 201);

        // Once.
        const reused = yield* Effect.flatMap(put(url, pdf), codeOf);

        assert.deepEqual(reused, [401, "unauthorized"]);
        assert.equal(h.app.db.sql.exec("SELECT 1 FROM pdf_files").toArray().length, 1);

        // Expired, unknown, or issued to a credential that is revoked since.
        const expiring = yield* linkFor({ title: "Expired", projectKey: "locus" });

        h.app.db.sql.exec("UPDATE file_links SET expires_at = 1 WHERE used_at IS NULL");
        const expired = yield* Effect.flatMap(put(expiring.upload.url, pdf), codeOf);

        assert.deepEqual(expired, [401, "unauthorized"]);
        const unknown = yield* Effect.flatMap(put(`${url}x`, pdf), codeOf);

        assert.deepEqual(unknown, [401, "unauthorized"]);

        const revoking = yield* linkFor({ title: "Revoked", projectKey: "locus" });

        const agentId = h.app.db.sql
          .exec<{ readonly credential_id: string }>(
            "SELECT credential_id FROM file_links WHERE used_at IS NULL AND expires_at > 1",
          )
          .toArray();

        Arr.forEach(agentId, ({ credential_id }) => {
          h.app.store.revokeCredential(credential_id);
        });
        const revoked = yield* Effect.flatMap(put(revoking.upload.url, pdf), codeOf);

        assert.deepEqual(revoked, [401, "unauthorized"]);
        assert.equal(h.app.db.sql.exec("SELECT 1 FROM pdf_files").toArray().length, 1);
      }),
    ));

  it("shows a person who opens an expired, used or unknown link a plain page; an agent keeps the JSON 401", () =>
    run(
      Effect.gen(function* () {
        const pdf = syntheticPdf({ pages: 2 });

        const opened = (url: string, accept: Option.Option<string>) =>
          send(
            Option.match(accept, {
              onNone: () => HttpClientRequest.get(url),
              onSome: (value) =>
                HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("accept", value)),
            }),
          );

        const browser = Option.some("text/html,application/xhtml+xml,*/*;q=0.8");

        // A restore link is issued only into an empty workspace: taken first, then spent.
        const restoreUrl = yield* Effect.flatMap(called("manual_restore", {}), ({ data }) =>
          Effect.map(Schema.decodeUnknownEffect(RestoreLink)(data), (link) => link.upload.url),
        );

        h.app.db.sql.exec(
          "UPDATE file_links SET used_at = 1 WHERE token_hash = ?",
          sha256(
            Str.slice(Str.lastIndexOf("/")(restoreUrl).pipe(Option.getOrElse(() => 0)) + 1)(
              restoreUrl,
            ),
          ),
        );

        const used = yield* linkFor({ title: "Used", projectKey: "locus" });

        assert.equal((yield* put(used.upload.url, pdf)).status, 201);
        const expiring = yield* linkFor({ title: "Expired", projectKey: "locus" });

        h.app.db.sql.exec("UPDATE file_links SET expires_at = 1 WHERE used_at IS NULL");
        const unknown = `${used.upload.url}x`;

        const expiredPage = yield* opened(expiring.upload.url, browser);
        const unknownPage = yield* opened(unknown, browser);
        const usedPage = yield* opened(used.picker.url, browser);

        Arr.forEach([expiredPage, unknownPage, usedPage], (page) => {
          const csp = page.headers.get("content-security-policy") ?? "";

          assert.equal(page.status, 401);
          assert.match(page.headers.get("content-type") ?? "", /^text\/html/u);
          assert.match(csp, /default-src 'none'/u);
          assert.match(csp, /frame-ancestors 'none'/u);
          assert.equal(page.headers.get("x-content-type-options"), "nosniff");
          assert.equal(page.headers.get("x-frame-options"), "DENY");
          assert.equal(page.headers.get("referrer-policy"), "no-referrer");
          assert.equal(page.headers.get("cache-control"), "no-store");
          assert.match(textOf(page), /Ask your agent for a new link\./u);
          assert.doesNotMatch(textOf(page), /unauthorized|valid file link/u);
        });

        assert.match(textOf(expiredPage), /This link has expired or was already used\./u);
        // Neutral words: a used link may have worked, and a download link sent nothing.
        assert.match(textOf(expiredPage), /<title>Link unavailable<\/title>/u);
        assert.match(textOf(expiredPage), /<h1>Link unavailable<\/h1>/u);
        assert.doesNotMatch(textOf(expiredPage), /Not sent|Send a PDF/u);
        assert.equal(textOf(unknownPage), textOf(expiredPage));

        // Spent, whatever its kind and whatever is asked of it: it answers as an expired link
        // does, and does not say that it was used.
        const form = new FormData();

        form.set("file", new Blob([new Uint8Array(pdf)], { type: "application/pdf" }), "x.pdf");

        const resent = yield* send(
          HttpClientRequest.bodyFormData(HttpClientRequest.post(used.picker.url), form).pipe(
            HttpClientRequest.setHeader("accept", "text/html,*/*;q=0.8"),
          ),
        );

        const restorePage = yield* opened(restoreUrl, browser);

        assert.deepEqual([usedPage.status, resent.status, restorePage.status], [401, 401, 401]);
        assert.equal(textOf(usedPage), textOf(expiredPage));
        assert.equal(textOf(resent), textOf(expiredPage));
        assert.equal(textOf(restorePage), textOf(expiredPage));

        // Only a page the client prefers, by its quality weights, is a page.
        const weighed = yield* Effect.forEach(
          [
            "application/json, text/html;q=0",
            "text/html;q=0.5, application/json",
            "text/*;q=0.2, */*;q=0.9",
          ],
          (accept) => Effect.flatMap(opened(unknown, Option.some(accept)), codeOf),
          { concurrency: 1 },
        );

        assert.deepEqual(
          weighed,
          Arr.makeBy(3, () => [401, "unauthorized"] as const),
        );

        const preferred = yield* Effect.forEach(
          ["application/json;q=0.5, text/html", "TEXT/HTML", "text/*, application/json;q=0.9"],
          (accept) => opened(unknown, Option.some(accept)),
          { concurrency: 1 },
        );

        Arr.forEach(preferred, (page) => {
          assert.equal(textOf(page), textOf(expiredPage));
        });

        // An agent, a script or curl: whatever it accepts but HTML, or a PUT, keeps the JSON 401.
        const api = yield* Effect.forEach(
          [
            opened(expiring.upload.url, Option.none()),
            opened(unknown, Option.some("application/json")),
            opened(unknown, Option.some("*/*")),
            opened(used.picker.url, Option.some("application/json")),
            opened(restoreUrl, Option.some("application/json")),
            send(
              HttpClientRequest.bodyUint8Array(
                HttpClientRequest.put(unknown).pipe(
                  HttpClientRequest.setHeader("accept", "text/html"),
                ),
                pdf,
                "application/pdf",
              ),
            ),
          ],
          (answer) => Effect.flatMap(answer, codeOf),
          { concurrency: 1 },
        );

        assert.deepEqual(
          api,
          Arr.makeBy(6, () => [401, "unauthorized"] as const),
        );

        // A range that names what Manual does not serve, a charset but UTF-8, is not a range for
        // its page; the most specific range that is one sets the page's weight.
        const unserved = yield* Effect.flatMap(
          opened(
            unknown,
            Option.some("text/html;charset=iso-8859-1, text/html;q=0, application/json;q=0.5"),
          ),
          codeOf,
        );

        assert.deepEqual(unserved, [401, "unauthorized"]);

        // A comma or a semicolon inside a quoted parameter splits nothing: no text/html range here
        // but the one weighed 0.
        const quoted = yield* Effect.flatMap(
          opened(
            unknown,
            Option.some('text/plain;foo="x,text/html,y",text/html;q=0,application/json;q=0.5'),
          ),
          codeOf,
        );

        assert.deepEqual(quoted, [401, "unauthorized"]);

        const served = yield* Effect.forEach(
          [
            'text/html;charset="UTF-8", application/json;q=0.5',
            "text/html;q=0, text/html;charset=utf-8, application/json;q=0.5",
          ],
          (accept) => opened(unknown, Option.some(accept)),
          { concurrency: 1 },
        );

        Arr.forEach(served, (page) => {
          assert.equal(textOf(page), textOf(expiredPage));
        });
      }),
    ));

  it("shows one picker with a strict policy, and takes the PDF its form sends", () =>
    run(
      Effect.gen(function* () {
        const pdf = syntheticPdf({ pages: 3, minBytes: 300 * 1024, seed: 3 });
        const link = yield* linkFor({ title: "Picked <b>", projectKey: "locus" });
        const page = yield* send(HttpClientRequest.get(link.picker.url));
        const html = textOf(page);
        const csp = page.headers.get("content-security-policy") ?? "";

        assert.equal(page.status, 200);
        assert.match(csp, /default-src 'none'/u);
        assert.match(csp, /form-action 'self'/u);
        assert.doesNotMatch(csp, /script-src|unsafe-inline/u);
        assert.equal(page.headers.get("referrer-policy"), "no-referrer");
        assert.doesNotMatch(html, /<script/u);
        assert.equal(Str.split('type="file"')(html).length, 2, "one file input");
        assert.match(html, /Picked &lt;b&gt;<\/strong> v1/u);
        assert.match(html, /50 MB/u);

        const form = new FormData();

        form.set("note", "ignored");
        form.set("file", new Blob([new Uint8Array(pdf)], { type: "application/pdf" }), "x.pdf");

        const sent = yield* send(
          HttpClientRequest.bodyFormData(HttpClientRequest.post(link.picker.url), form),
        );

        assert.equal(sent.status, 201, textOf(sent));
        assert.match(textOf(sent), /<h1>Sent<\/h1>/u);

        const stored = h.app.db.sql
          .exec<{ readonly sha256: string; readonly page_count: number }>(
            "SELECT sha256, page_count FROM pdf_files",
          )
          .toArray();

        assert.deepEqual(
          Arr.map(stored, (row) => [row.sha256, row.page_count]),
          [[sha256(pdf), 3]],
        );

        // The page again, once used, in a browser.
        const again = yield* send(
          HttpClientRequest.get(link.picker.url).pipe(
            HttpClientRequest.setHeader("accept", "text/html"),
          ),
        );

        assert.equal(again.status, 401);
        assert.match(textOf(again), /already used/u);
      }),
    ));

  it("tells a person on the picker page in plain words why a file was refused; the PUT keeps the detail", () =>
    run(
      Effect.gen(function* () {
        const link = yield* linkFor({ title: "Plain refusals", projectKey: "locus" });
        const notPdf = new TextEncoder().encode(`<html>${Str.repeat(2000)("x")}</html>`);

        const picked = (bytes: Option.Option<Uint8Array>) => {
          const form = new FormData();

          if (Option.isSome(bytes)) {
            form.set(
              "file",
              new Blob([new Uint8Array(bytes.value)], { type: "application/pdf" }),
              "x.pdf",
            );
          }

          return send(
            HttpClientRequest.bodyFormData(HttpClientRequest.post(link.picker.url), form),
          );
        };

        const pages = yield* Effect.forEach(
          [
            Option.some(notPdf),
            Option.some(syntheticPdf({ pages: 2, encrypted: true })),
            Option.none<Uint8Array>(),
          ],
          (bytes) =>
            Effect.map(picked(bytes), (answer) => [answer.status, textOf(answer)] as const),
          { concurrency: 1 },
        );

        assert.deepEqual(
          Arr.map(pages, ([status]) => status),
          [415, 422, 422],
        );
        assert.match(pages[0]?.[1] ?? "", /This file isn(?:'|&#39;|&#x27;)t a PDF\./u);
        assert.match(pages[1]?.[1] ?? "", /protected by a password/u);
        assert.match(pages[2]?.[1] ?? "", /No file was chosen/u);

        for (const [, html] of pages) {
          assert.doesNotMatch(html, /%PDF-|%%EOF|1024 bytes|not_a_pdf|pdf_encrypted|pdf_missing/u);
        }

        // An agent's raw PUT still gets the machine code and the technical detail.
        const raw = yield* put(link.upload.url, notPdf);

        const said = yield* decoded(
          Schema.Struct({ error: Schema.Struct({ code: Schema.String, message: Schema.String }) }),
          raw,
        );

        assert.equal(raw.status, 415);
        assert.equal(said.error.code, "not_a_pdf");
        assert.match(said.error.message, /%PDF- header/u);
      }),
    ));

  it("answers a link that expires while its form is sent as any dead link, by what the client accepts", () =>
    run(
      Effect.gen(function* () {
        const pdf = syntheticPdf({ pages: 2, seed: 9 });
        const boundary = "expiring-boundary";
        const encoder = new TextEncoder();

        // 24 MiB in a field before the file: past what the sockets buffer, so the server has
        // looked the link up and is reading the form when the link expires under it.
        const expiringForm = () =>
          Stream.concat(
            Stream.make(
              encoder.encode(
                `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\n`,
              ),
            ),
            Stream.range(1, 24).pipe(
              Stream.tap((mib) =>
                mib === 20
                  ? Effect.sync(() => {
                      h.app.db.sql.exec(
                        "UPDATE file_links SET expires_at = 1 WHERE used_at IS NULL",
                      );
                    })
                  : Effect.void,
              ),
              Stream.map(() => new Uint8Array(MIB).fill(97)),
            ),
          ).pipe(
            Stream.concat(
              Stream.make(
                encoder.encode(
                  `\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="x.pdf"\r\nContent-Type: application/pdf\r\n\r\n`,
                ),
                pdf,
                encoder.encode(`\r\n--${boundary}--\r\n`),
              ),
            ),
          );

        const sentWhileExpiring = (accept: string) =>
          Effect.gen(function* () {
            const link = yield* linkFor({ title: "Expiring", projectKey: "locus" });

            return yield* send(
              HttpClientRequest.bodyStream(
                HttpClientRequest.post(link.picker.url).pipe(
                  HttpClientRequest.setHeader("accept", accept),
                ),
                expiringForm(),
                { contentType: `multipart/form-data; boundary=${boundary}` },
              ),
            );
          });

        const page = yield* sentWhileExpiring("text/html,application/xhtml+xml,*/*;q=0.8");

        assert.equal(page.status, 401);
        assert.match(page.headers.get("content-type") ?? "", /^text\/html/u);
        assert.match(textOf(page), /<h1>Link unavailable<\/h1>/u);
        assert.match(textOf(page), /This link has expired or was already used\./u);
        assert.doesNotMatch(textOf(page), /Not sent|Send a PDF/u);

        const agent = yield* sentWhileExpiring("application/json");

        const agentCode = yield* codeOf(agent);

        assert.deepEqual(agentCode, [401, "unauthorized"]);

        const [stored] = h.app.db.sql
          .exec<{ readonly n: number }>(
            "SELECT COUNT(*) AS n FROM file_links WHERE used_at IS NOT NULL",
          )
          .toArray();

        assert.equal(stored?.n, 0, "no expired link was spent");
      }),
    ));

  it("answers the loser of two uploads on one link as a dead link, and tells it no revision", () =>
    run(
      Effect.gen(function* () {
        const boundary = "racing-boundary";
        const encoder = new TextEncoder();

        /** A form whose PUT twin, on the same link, is sent and stored while the form is read. */
        const raced = (accept: string) =>
          Effect.gen(function* () {
            const created = yield* Effect.flatMap(
              linkFor({ title: "Raced", projectKey: "locus" }),
              (link) =>
                Effect.flatMap(put(link.upload.url, syntheticPdf({ pages: 1 })), (sent) =>
                  decoded(Uploaded, sent),
                ),
            );

            const next = yield* linkFor({ documentId: created.documentId, baseRevision: 1 });
            const client = yield* HttpClient.HttpClient;
            const winner = { status: 0 };

            const form = Stream.concat(
              Stream.make(
                encoder.encode(
                  `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\n`,
                ),
              ),
              Stream.range(1, 24).pipe(
                Stream.tap((mib) =>
                  mib === 20
                    ? client
                        .execute(
                          HttpClientRequest.bodyUint8Array(
                            HttpClientRequest.put(next.upload.url),
                            syntheticPdf({ pages: 2, seed: 4 }),
                            "application/pdf",
                          ),
                        )
                        .pipe(
                          Effect.flatMap((response) =>
                            Effect.map(response.arrayBuffer, () => {
                              winner.status = response.status;
                            }),
                          ),
                          Effect.orDie,
                        )
                    : Effect.void,
                ),
                Stream.map(() => new Uint8Array(MIB).fill(97)),
              ),
            ).pipe(
              Stream.concat(
                Stream.make(
                  encoder.encode(
                    `\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="x.pdf"\r\nContent-Type: application/pdf\r\n\r\n`,
                  ),
                  syntheticPdf({ pages: 3, seed: 5 }),
                  encoder.encode(`\r\n--${boundary}--\r\n`),
                ),
              ),
            );

            const answer = yield* send(
              HttpClientRequest.bodyStream(
                HttpClientRequest.post(next.picker.url).pipe(
                  HttpClientRequest.setHeader("accept", accept),
                ),
                form,
                { contentType: `multipart/form-data; boundary=${boundary}` },
              ),
            );

            assert.equal(winner.status, 201, "the PUT on the same link was stored first");

            return answer;
          });

        const page = yield* raced("text/html,application/xhtml+xml,*/*;q=0.8");

        assert.equal(page.status, 401);
        assert.match(textOf(page), /<h1>Link unavailable<\/h1>/u);
        assert.doesNotMatch(textOf(page), /revision|Not sent/iu);

        const agent = yield* raced("application/json");
        const agentCode = yield* codeOf(agent);

        assert.deepEqual(agentCode, [401, "unauthorized"]);
      }),
    ));

  it("takes a PDF only as a raw PUT of application/pdf or the picker's form, and a form only from its own page", () =>
    run(
      Effect.gen(function* () {
        const pdf = syntheticPdf({ pages: 2, seed: 5 });
        const link = yield* linkFor({ title: "Strict intake", projectKey: "locus" });
        const { url } = link.upload;
        const boundary = "strict-boundary";

        const envelope = new TextEncoder().encode(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="x.pdf"\r\nContent-Type: application/pdf\r\n\r\n`,
        );

        const wrapped = new Uint8Array(envelope.byteLength + pdf.byteLength + 64);

        wrapped.set(envelope);
        wrapped.set(pdf, envelope.byteLength);
        wrapped.set(
          new TextEncoder().encode(`\r\n--${boundary}--\r\n`),
          envelope.byteLength + pdf.byteLength,
        );

        const form = new FormData();

        form.set("file", new Blob([new Uint8Array(pdf)], { type: "application/pdf" }), "x.pdf");

        const refused = yield* Effect.forEach(
          [
            // A form envelope sent by PUT was once stored as the PDF itself.
            put(url, wrapped, `multipart/form-data; boundary=${boundary}`),
            put(url, pdf, "application/octet-stream"),
            put(url, pdf, ""),
            send(
              HttpClientRequest.bodyUint8Array(HttpClientRequest.post(url), pdf, "application/pdf"),
            ),
          ],
          (answer) => Effect.flatMap(answer, codeOf),
          { concurrency: 1 },
        );

        assert.deepEqual(refused, [
          [415, "unsupported_media_type"],
          [415, "unsupported_media_type"],
          [415, "unsupported_media_type"],
          [415, "unsupported_media_type"],
        ]);

        const foreign = yield* send(
          HttpClientRequest.bodyFormData(
            HttpClientRequest.post(link.picker.url).pipe(
              HttpClientRequest.setHeader("origin", "https://attacker.example"),
            ),
            form,
          ),
        );

        // The raw bytes from another site's page too, answered in JSON.
        const foreignPut = yield* Effect.flatMap(
          send(
            HttpClientRequest.bodyUint8Array(
              HttpClientRequest.put(url).pipe(
                HttpClientRequest.setHeader("origin", "https://attacker.example"),
              ),
              pdf,
              "application/pdf",
            ),
          ),
          codeOf,
        );

        assert.deepEqual(foreignPut, [403, "origin_not_allowed"]);
        assert.equal(foreign.status, 403);
        assert.match(textOf(foreign), /sent from another website/u);
        assert.equal(h.app.db.sql.exec("SELECT 1 FROM pdf_files").toArray().length, 0);

        // Its own page's origin, and a raw PUT without any Origin, are taken.
        const own = yield* send(
          HttpClientRequest.bodyFormData(
            HttpClientRequest.post(link.picker.url).pipe(
              HttpClientRequest.setHeader("origin", new URL(link.picker.url).origin),
            ),
            form,
          ),
        );

        assert.equal(own.status, 201, textOf(own));

        const stored = h.app.db.sql
          .exec<{ readonly sha256: string }>("SELECT sha256 FROM pdf_files")
          .toArray();

        assert.deepEqual(
          Arr.map(stored, (row) => row.sha256),
          [sha256(pdf)],
        );
      }),
    ));

  it("counts every byte of a form against the limit, the parts it skips included", () =>
    run(
      Effect.gen(function* () {
        const link = yield* linkFor({ title: "Big note", projectKey: "locus" });
        const boundary = "limit-boundary";
        const encoder = new TextEncoder();

        // No Content-Length: 51 MiB in a field that is not the file.
        const body = Stream.concat(
          Stream.make(
            encoder.encode(`--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\n`),
          ),
          Stream.range(1, 51).pipe(Stream.map(() => new Uint8Array(MIB).fill(97))),
        );

        const answer = yield* send(
          HttpClientRequest.bodyStream(HttpClientRequest.post(link.picker.url), body, {
            contentType: `multipart/form-data; boundary=${boundary}`,
          }),
        );

        assert.equal(answer.status, 413);
        assert.match(textOf(answer), /too large/u);
      }),
    ));

  it("refuses competing targets for a new PDF before issuing a link", () =>
    run(
      Effect.gen(function* () {
        const { data } = yield* called("manual_upload_pdf", {
          title: "Two targets",
          projectKey: "locus",
          sessionId: "ses_any",
        });

        const refusal = yield* Schema.decodeUnknownEffect(ToolRefusal)(data);

        assert.equal(refusal.error, "invalid_arguments");
        assert.equal(h.app.db.sql.exec("SELECT 1 FROM file_links").toArray().length, 0);
      }),
    ));
});

describe("PDF intake", () => {
  /** Every PDF these tests count, by digest, with each count given: PDF.js checks them last. */
  const counted = new Map<string, { readonly bytes: Uint8Array; readonly counts: Set<number> }>();

  const scanned = (bytes: Uint8Array, piece: number) => {
    const scanner = pdfScanner(50 * MIB);

    Arr.forEach(Arr.range(0, Math.ceil(bytes.byteLength / piece) - 1), (index) =>
      scanner.push(bytes.subarray(index * piece, (index + 1) * piece)),
    );

    const result = scanner.finish();
    const digest = sha256(bytes);
    const seen = counted.get(digest) ?? { bytes, counts: new Set<number>() };

    counted.set(digest, seen);

    if (Result.isSuccess(result) && Option.isSome(result.success.pageCount)) {
      seen.counts.add(result.success.pageCount.value);
    }

    return result;
  };

  it("counts pages only from a direct, positive root count", () => {
    const counted = (count: string, beforeCount = "") =>
      Option.getOrNull(
        Result.getOrThrow(scanned(syntheticPdf({ pages: 1, count, beforeCount }), 4096)).pageCount,
      );

    assert.equal(counted("1"), 1);
    assert.equal(counted("4 0 R"), null);
    assert.equal(counted("12  0  R"), null);
    assert.equal(counted("0"), null);

    // A reference whatever is between its tokens: many spaces, line breaks, comments.
    assert.equal(counted(`4${Str.repeat(17)(" ")}0 R`), null);
    assert.equal(counted("4 % the count is elsewhere\n0 R"), null);
    assert.equal(counted("4\r\n0\r\nR"), null);
    assert.equal(counted("4 0 % then\n R"), null);
    // However far apart its tokens are.
    assert.equal(counted(`4${Str.repeat(300)(" ")}0 R`), null);
    // A plain number, with a comment after it, is still read.
    assert.equal(counted("1 % one page\n"), 1);
  });

  it("reads only the page tree's own /Count, not one in a comment, a string or a nested dictionary", () => {
    const counted = (count: string, beforeCount: string) =>
      Option.getOrNull(
        Result.getOrThrow(scanned(syntheticPdf({ pages: 1, count, beforeCount }), 4096)).pageCount,
      );

    // PDF.js says 1 page for each: the root's own count is a reference, so the tablet counts.
    assert.equal(counted("4 0 R", "% /Count 42\n"), null);
    assert.equal(counted("4 0 R", "/Title (/Count 42) "), null);
    assert.equal(counted("4 0 R", "/Title (a (nested\\) /Count 42) string) "), null);
    assert.equal(counted("4 0 R", "/Title <2F436F756E74203432> "), null);
    assert.equal(counted("4 0 R", "/Resources << /Count 42 >> "), null);
    assert.equal(counted("4 0 R", "/Resources << /Inner << /Count 42 >> >> "), null);
    assert.equal(counted("4 0 R", "/Kids2 [ /Count 42 ] "), null);

    // Around a genuine direct count, the same things leave it as it is.
    assert.equal(counted("1", "% /Count 42\n"), 1);
    assert.equal(counted("1", "/Title (/Count 42) "), 1);
    assert.equal(counted("1", "/Resources << /Count 42 >> "), 1);

    // Two counts in the root itself: which one holds can not be told.
    assert.equal(counted("1", "/Count 1 "), null);
    // A dictionary that does not end within what is read: uncertain.
    assert.equal(counted("1", "/Title (never closed "), null);
  });

  it("is not fooled by an object written in a comment or a string: the count is right or null", () => {
    const counted = (options: Omit<SyntheticPdf, "pages">) =>
      Option.getOrNull(
        Result.getOrThrow(scanned(syntheticPdf({ pages: 1, ...options }), 4096)).pageCount,
      );

    const fake = "55 0 obj << /Type /Pages /Count 42 >> endobj";

    // A comment between objects is read past whole: the count stays right.
    assert.equal(counted({ afterRoot: `% endobj ${fake}\n` }), 1);
    assert.equal(counted({ afterRoot: `% ${fake}\n` }), 1);
    // In the root's own dictionary, a comment or a string that holds an `endobj` is read as one.
    assert.equal(counted({ beforeCount: `% endobj ${fake}\n` }), 1);
    assert.equal(counted({ beforeCount: `/Title (endobj ${fake}) ` }), 1);
    // A page's text, in its content stream: skipped by the stream's own /Length.
    assert.equal(counted({ firstPageText: fake }), 1);
    // Even when the text says `endstream`, and opens a stream of its own after the fake object.
    assert.equal(counted({ firstPageText: `endstream endobj ${fake}` }), 1);
    assert.equal(
      counted({ firstPageText: "endstream endobj 55 0 obj << /Type /Pages /Count 42 >> stream" }),
      1,
    );
  });

  it("does not take an escaped name for a plain one: a page tree with one is not counted", () => {
    // Two pages under two child nodes, as PDF.js counts them.
    const tree = (edit: (objects: ReadonlyArray<string>) => ReadonlyArray<string>) => {
      const objects = edit([
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>",
        "<< /Type /Pages /Parent 2 0 R /Kids [4 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 3 0 R /MediaBox [0 0 612 792] >>",
        "<< /Type /Page /Parent 6 0 R /MediaBox [0 0 612 792] >>",
        "<< /Type /Pages /Parent 2 0 R /Kids [5 0 R] /Count 1 >>",
      ]);

      return Option.getOrNull(Result.getOrThrow(scanned(rawPdf(objects), 4096)).pageCount);
    };

    const replaced =
      (index: number, from: string, to: string) => (objects: ReadonlyArray<string>) =>
        Arr.map(objects, (object, at) => (at === index ? Str.replace(from, to)(object) : object));

    assert.equal(
      tree((objects) => objects),
      2,
    );
    // `/Par#65nt` is `/Parent`: the child is no root, and its count must not stand for the tree's.
    assert.equal(tree(replaced(2, "/Parent", "/Par#65nt")), null);
    assert.equal(tree(replaced(1, "/Type", "/Typ#65")), null);
    assert.equal(tree(replaced(1, "/Pages", "/Pag#65s")), null);
    assert.equal(tree(replaced(1, "/Count", "/C#6Funt")), null);
  });

  it("counts only a plain PDF: one revision, no object streams, direct stream lengths", () => {
    const encoder = new TextEncoder();
    const pdf = rawPdf;

    const content = "BT (endstream endobj) Tj ET";

    const base = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>",
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ];

    const replaced = (index: number, object: string) =>
      Arr.map(base, (current, at) => (at === index ? object : current));

    // The same answer in pieces of any size.
    const count = (bytes: Uint8Array) => {
      const [first, ...others] = Arr.map([1, 3, 4096], (piece) =>
        Option.getOrNull(Result.getOrThrow(scanned(bytes, piece)).pageCount),
      );

      Arr.forEach(others, (other) => {
        assert.equal(other, first);
      });

      return first;
    };

    assert.equal(count(pdf(base)), 1);
    // Comments are whitespace wherever they stand, and whitespace may follow the end marker.
    assert.equal(
      count(pdf(replaced(1, "<< /Type%a comment\n/Pages /Kids [3 0 R] /Count 1 >>"))),
      1,
    );
    assert.equal(count(pdf(base, { after: "\r\n \n" })), 1);
    // A page tree no reference reaches, and a page none does: ignored, as PDF.js ignores them.
    assert.equal(count(pdf([...base, "<< /Type /Pages /Kids [] /Count 1 >>"])), 1);
    assert.equal(count(pdf([...base, "<< /Type /Page /Parent 2 0 R >>"])), 1);
    // A stream's end of line may be CRLF, before its data and after it.
    assert.equal(
      count(pdf(replaced(3, `<< /Length ${content.length} >>\nstream\r\n${content}\r\nendstream`))),
      1,
    );

    // An update that writes the root again, with a /Type that only a tokenizer reads, or in an
    // object stream: PDF.js reads the update; a scan of a plain file does not try.
    const updates = Arr.map(
      [
        "2 0 obj\n<< /Type%\n/Pages /Kids [3 0 R] /Count 42 >>\nendobj\n",
        `9 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Length 37 >>\nstream\n2 0 << /Type /Pages /Count 9 >>\nendstream\nendobj\n`,
      ],
      (update) => {
        const first = syntheticPdf({ pages: 2 });

        const tail = encoder.encode(
          `${update}trailer\n<< /Root 1 0 R /Prev 9 >>\nstartxref\n0\n%%EOF\n`,
        );

        const joined = new Uint8Array(first.byteLength + tail.byteLength);

        joined.set(first);
        joined.set(tail, first.byteLength);

        return joined;
      },
    );

    const uncounted = [
      ...updates,
      // Not one revision: a second marker, a second startxref, or anything after the marker.
      pdf(base, { after: "%%EOF\n" }),
      pdf(base, { after: "startxref\n0\n%%EOF\n" }),
      pdf(base, { after: "x\n" }),
      pdf(base, { startxref: false }),
      // Object or cross-reference streams, under any spelling.
      pdf([...base, "<< /Type /ObjStm /N 0 /First 0 /Length 0 >>\nstream\n\nendstream"]),
      pdf([...base, "<< /Type /Obj#53tm /N 0 /First 0 /Length 0 >>\nstream\n\nendstream"]),
      pdf([...base, "<< /Type /XRef /Size 6 /W [1 1 1] /Length 0 >>\nstream\n\nendstream"]),
      pdf(base, { trailer: " /XRefStm 0" }),
      // A stream without a direct /Length that ends it exactly.
      pdf([
        ...replaced(3, `<< /Length 5 0 R >>\nstream\n${content}\nendstream`),
        String(content.length),
      ]),
      pdf(replaced(3, `<< >>\nstream\n${content}\nendstream`)),
      pdf(replaced(3, `<< /Length ${content.length - 1} >>\nstream\n${content}\nendstream`)),
      pdf(replaced(3, `<< /Length ${content.length + 2} >>\nstream\n${content}\nendstream`)),
      pdf(replaced(3, `<< /Length ${content.length} >>\nstream\n${content}\n\nendstream`)),
      pdf(replaced(3, `<< /Length ${content.length} >>\nstream ${content}\nendstream`)),
      pdf(replaced(3, `<< /Length ${content.length} /Length 0 >>\nstream\n${content}\nendstream`)),
      // A root whose direct count its pages do not agree with, or that says its type twice.
      pdf(replaced(1, "<< /Type /Pages /Kids [3 0 R] /Count 2 >>")),
      pdf(replaced(1, "<< /Type /Pages /Type /Pages /Kids [3 0 R] /Count 1 >>")),
      // Malformed: a dictionary that does not close, a stray `>`, a key without its value.
      pdf(replaced(1, "<< /Type /Pages /Kids [3 0 R] /Count 1")),
      pdf(replaced(1, "<< /Type /Pages /Kids [3 0 R] > /Count 1 >>")),
      pdf(replaced(1, "<< /Type /Pages /Kids [3 0 R] /Count >>")),
    ];

    Arr.forEach(uncounted, (bytes, index) => {
      assert.equal(count(bytes), null, `case ${index}`);
    });
  });

  it("counts only the page tree a reader reaches from the trailer, and every node in it", () => {
    const count = (objects: ReadonlyArray<string>) => {
      const bytes = rawPdf(objects);

      // Byte by byte while that is quick; the 100,000 keys below in larger pieces.
      const pieces = bytes.byteLength < 64 * 1024 ? [1, 7, 4096] : [4096, 65_536];

      const [first, ...others] = Arr.map(pieces, (piece) =>
        Option.getOrNull(Result.getOrThrow(scanned(bytes, piece)).pageCount),
      );

      Arr.forEach(others, (other) => {
        assert.equal(other, first);
      });

      return first;
    };

    const page = (parent: number) => `<< /Type /Page /Parent ${parent} 0 R >>`;
    const catalog = "<< /Type /Catalog /Pages 2 0 R >>";

    // A root whose /Count its kids do not reach, beside an orphan page: PDF.js reads 1. The orphan
    // is not counted, and a count the walk does not find is no count.
    assert.equal(
      count([catalog, "<< /Type /Pages /Kids [3 0 R] /Count 2 >>", page(2), page(2)]),
      null,
    );
    assert.equal(
      count([catalog, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", page(2), page(2)]),
      1,
    );

    // The root the catalog names has an indirect /Type; an unused root beside it says 2: PDF.js
    // reads the first, with 1 page. Its type is not read, so it is not counted.
    const hidden = [
      catalog,
      "<< /Type 6 0 R /Kids [3 0 R] /Count 1 >>",
      page(2),
      "<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>",
      "<< /Type /Pages /Kids [5 0 R] /Count 1 >>",
      "/Pages",
      page(4),
    ];

    assert.equal(count(hidden), null);
    // Indirect /Kids or /Count on the way: not read either.
    assert.equal(
      count([catalog, "<< /Type /Pages /Kids 4 0 R /Count 1 >>", page(2), "[3 0 R]"]),
      null,
    );
    assert.equal(
      count([catalog, "<< /Type /Pages /Kids [3 0 R] /Count 4 0 R >>", page(2), "1"]),
      null,
    );

    // A key given twice, in any dictionary, however often: no count, and nothing kept for each.
    const twice = (key: string, times: number) => Str.repeat(times)(`${key} `);

    assert.equal(
      count([catalog, `<< /Type /Pages /Kids [3 0 R] ${twice("/Count 1", 100_000)}>>`, page(2)]),
      null,
    );
    assert.equal(
      count([
        catalog,
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        page(2),
        `<< ${twice("/Length 0", 100_000)}>>\nstream\n\nendstream`,
      ]),
      null,
    );
    assert.equal(
      count([
        catalog,
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        `<< /Type /Page /Parent 2 0 R /Resources << /A 1 /A 2 >> >>`,
      ]),
      null,
    );

    // The walk: two levels, then a cycle, a node reached twice, a kid that is missing or no page,
    // a kid that is no reference, and a tree deeper than any is read.
    assert.equal(
      count([
        catalog,
        "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
        "<< /Type /Pages /Parent 2 0 R /Kids [5 0 R] /Count 1 >>",
        "<< /Type /Pages /Parent 2 0 R /Kids [6 0 R] /Count 1 >>",
        page(3),
        page(4),
      ]),
      2,
    );
    assert.equal(count([catalog, "<< /Type /Pages /Kids [2 0 R] /Count 1 >>"]), null);
    assert.equal(
      count([catalog, "<< /Type /Pages /Kids [3 0 R 3 0 R] /Count 2 >>", page(2)]),
      null,
    );
    assert.equal(
      count([catalog, "<< /Type /Pages /Kids [3 0 R 9 0 R] /Count 2 >>", page(2)]),
      null,
    );
    assert.equal(
      count([
        catalog,
        "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
        page(2),
        "<< /Type /Font >>",
      ]),
      null,
    );
    assert.equal(count([catalog, "<< /Type /Pages /Kids [3 0 R 1] /Count 1 >>", page(2)]), null);

    const chain = (levels: number) => [
      catalog,
      ...Arr.makeBy(levels, (level) =>
        level === 0
          ? "<< /Type /Pages /Kids [3 0 R] /Count 1 >>"
          : `<< /Type /Pages /Parent ${level + 1} 0 R /Kids [${level + 3} 0 R] /Count 1 >>`,
      ),
      page(levels + 1),
    ];

    assert.equal(count(chain(60)), 1);
    assert.equal(count(chain(70)), null);
  });

  it("finds each object of the tree where the cross-reference table says a reader finds it", () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const good = rawPdf([
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R >>",
    ]);

    const text = decoder.decode(good);

    const pageCount = (edited: string) =>
      Option.getOrNull(Result.getOrThrow(scanned(encoder.encode(edited), 4096)).pageCount);

    assert.equal(pageCount(text), 1);

    const entry = (number: number) =>
      Arr.getUnsafe(Str.split("\n")(Str.split("xref\n")(text)[1] ?? ""), number + 1);

    const moved = (number: number, edit: (line: string) => string) =>
      Str.replace(entry(number), edit(entry(number)))(text);

    // The root's entry one byte off, or free; startxref that does not name the table.
    assert.equal(
      pageCount(
        moved(
          2,
          (line) =>
            `${Str.padStart(10, "0")(String(Number(Str.slice(0, 10)(line)) + 1))}${Str.slice(10)(line)}`,
        ),
      ),
      null,
    );
    assert.equal(pageCount(moved(3, (line) => Str.replace(" n ", " f ")(line))), null);
    assert.equal(pageCount(Str.replace(/startxref\n\d+/u, "startxref\n9")(text)), null);
    // A generation the reference does not name.
    assert.equal(pageCount(Str.replace("/Kids [3 0 R]", "/Kids [3 1 R]")(text)), null);
  });

  it("gives no count where PDF.js reads a crafted file its own way", () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const page = "<< /Type /Page /Parent 2 0 R >>";

    const base = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      page,
    ];

    const count = (bytes: Uint8Array) => {
      const [first, ...others] = Arr.map([1, 7, 4096], (piece) =>
        Option.getOrNull(Result.getOrThrow(scanned(bytes, piece)).pageCount),
      );

      Arr.forEach(others, (other) => {
        assert.equal(other, first);
      });

      return first;
    };

    const text = decoder.decode(rawPdf(base));

    const edited = (from: string | RegExp, to: string) =>
      encoder.encode(Str.replace(from, to)(text));

    assert.equal(count(rawPdf(base)), 1);

    // An xref subsection that does not start at object 0, a second one, or an object 0 in use:
    // PDF.js renumbers some of these, and then finds an object this reading does not.
    assert.equal(count(edited("xref\n0 4\n0000000000 65535 f \n", "xref\n1 3\n")), null);
    assert.equal(count(edited("xref\n0 4\n", "xref\n1 4\n")), null);
    assert.equal(count(edited(/xref\n0 4\n(\d{10} \d{5} f \n)/u, "xref\n0 1\n$1" + "1 3\n")), null);
    assert.equal(count(edited("0000000000 65535 f", "0000000000 65535 n")), null);

    // A catalog, a node or a page written as a stream: PDF.js takes none of them.
    const asStream = (object: string) =>
      `${Str.slice(0, -2)(object)}/Length 0 >>\nstream\n\nendstream`;

    assert.equal(
      count(rawPdf([asStream(Arr.getUnsafe(base, 0)), Arr.getUnsafe(base, 1), page])),
      null,
    );
    assert.equal(
      count(rawPdf([Arr.getUnsafe(base, 0), asStream(Arr.getUnsafe(base, 1)), page])),
      null,
    );
    assert.equal(
      count(rawPdf([Arr.getUnsafe(base, 0), Arr.getUnsafe(base, 1), asStream(page)])),
      null,
    );

    // A linearization dictionary, in any object, at any depth: PDF.js may count from it.
    assert.equal(count(rawPdf([...base, "<< /Linearized 1 /L 1000 /N 1 >>"])), null);
    assert.equal(count(rawPdf([...base, "<< /Hint << /Linearized 1 >> >>"])), null);

    // `startxref` anywhere but the one marker: in a comment, a string or a stream, PDF.js may take
    // it for the file's.
    assert.equal(
      count(rawPdf([...Arr.take(base, 2), "<< /Type /Page /Parent 2 0 R % startxref 0\n>>"])),
      null,
    );
    assert.equal(
      count(rawPdf([...Arr.take(base, 2), "<< /Type /Page /Parent 2 0 R /T (startxref) >>"])),
      null,
    );
    assert.equal(count(rawPdf([...base, "<< /Length 9 >>\nstream\nstartxref\nendstream"])), null);
    assert.equal(count(rawPdf(base, { after: "%startxref\n" })), null);
  });

  it("scans long runs of digits in linear time, and forgets pages past what it remembers", () => {
    const encoder = new TextEncoder();
    const digits = Str.repeat(1024 * 1024)("7");

    const runPdf = encoder.encode(
      `%PDF-1.7\n1 0 obj\n<< /Length ${digits.length} >>\nstream\n${digits}\nendstream\nendobj\n%%EOF\n`,
    );

    const started = performance.now();

    const result = scanned(runPdf, 64 * 1024);

    assert.ok(Result.isSuccess(result));

    // Backtracking over the run, as before, took minutes for a mebibyte.
    assert.ok(performance.now() - started < 3000, "a mebibyte of digits scans quickly");

    const manyPages = encoder.encode(
      `%PDF-1.7\n${Arr.join(
        Arr.map(Arr.range(1, 20_001), (n) => `${n} 0 obj << /Type /Page >> endobj\n`),
        "",
      )}%%EOF\n`,
    );

    assert.equal(
      Option.getOrNull(Result.getOrThrow(scanned(manyPages, 64 * 1024)).pageCount),
      null,
    );
  });

  it("counts pages in pieces of any size, and leaves an incrementally updated PDF to the tablet", () => {
    const plain = syntheticPdf({ pages: 5 });
    const updated = syntheticPdf({ pages: 5, dropLastPageInUpdate: true });

    Arr.forEach([1, 7, 64, 4096, updated.byteLength], (piece) => {
      const result = scanned(plain, piece);
      const update = scanned(updated, piece);

      assert.ok(Result.isSuccess(result));
      assert.deepEqual(result.success.pageCount, Option.some(5));
      // An update writes objects again: which of them hold is the reader's to tell, not a scan's.
      assert.ok(Result.isSuccess(update));
      assert.deepEqual(update.success.pageCount, Option.none());
    });

    // A page tree inside object streams cannot be counted without inflating them.
    const hidden = new TextEncoder().encode(
      "%PDF-1.7\n1 0 obj\n<< /Type /ObjStm /N 3 /First 10 /Length 0 >>\nstream\n\nendstream\nendobj\n2 0 obj\n<< /Type /Page >>\nendobj\nstartxref\n0\n%%EOF\n",
    );

    const counted = scanned(hidden, 5);

    assert.ok(Result.isSuccess(counted));
    assert.deepEqual(counted.success.pageCount, Option.none());
  });

  /**
   * The differential's own PDFs, so that it compares even when run alone: the synthetic fixtures
   * and every crafted file the reviews found, each built as the tests above build it.
   */
  const corpus = (): ReadonlyArray<Uint8Array> => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const fake = "55 0 obj << /Type /Pages /Count 42 >> endobj";
    const page = (parent: number) => `<< /Type /Page /Parent ${parent} 0 R >>`;
    const catalog = "<< /Type /Catalog /Pages 2 0 R >>";
    const base = [catalog, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", page(2)];
    const text = decoder.decode(rawPdf(base));

    const edited = (from: string | RegExp, to: string) =>
      encoder.encode(Str.replace(from, to)(text));

    const asStream = (object: string) =>
      `${Str.slice(0, -2)(object)}/Length 0 >>\nstream\n\nendstream`;

    const updated = (update: string) => {
      const first = syntheticPdf({ pages: 2 });

      const tail = encoder.encode(
        `${update}trailer\n<< /Root 1 0 R /Prev 9 >>\nstartxref\n0\n%%EOF\n`,
      );

      const joined = new Uint8Array(first.byteLength + tail.byteLength);

      joined.set(first);
      joined.set(tail, first.byteLength);

      return joined;
    };

    const twoLevels = [
      catalog,
      "<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>",
      "<< /Type /Pages /Parent 2 0 R /Kids [4 0 R] /Count 1 >>",
      page(3),
      page(6),
      "<< /Type /Pages /Parent 2 0 R /Kids [5 0 R] /Count 1 >>",
    ];

    return [
      // The synthetic fixtures.
      ...Arr.map(
        [
          { pages: 1 },
          { pages: 5 },
          { pages: 36 },
          { pages: 12, minBytes: 2 * MIB },
          { pages: 5, dropLastPageInUpdate: true },
          { pages: 3, count: "4 0 R" },
          { pages: 3, count: "4" },
          { pages: 1, beforeCount: "% /Count 42\n" },
          { pages: 1, beforeCount: "/Title (/Count 42) " },
          { pages: 1, beforeCount: "/Resources << /Count 42 >> " },
          // Round 5: an object written in a comment, a string or a content stream.
          { pages: 1, afterRoot: `% endobj ${fake}\n` },
          { pages: 1, beforeCount: `% endobj ${fake}\n` },
          { pages: 1, beforeCount: `/Title (endobj ${fake}) ` },
          { pages: 1, firstPageText: `endstream endobj ${fake}` },
          // Round 6: a content stream that fakes both of a stream's ends.
          {
            pages: 1,
            firstPageText: "endstream endobj 55 0 obj << /Type /Pages /Count 42 >> stream",
          },
        ],
        (options) => syntheticPdf(options),
      ),
      // Round 5: escaped names in a two-level tree.
      rawPdf(twoLevels),
      rawPdf(
        Arr.map(twoLevels, (object, at) =>
          at === 2 ? Str.replace("/Parent", "/Par#65nt")(object) : object,
        ),
      ),
      // Round 6: an update that writes the root again, by a split /Type or in an object stream.
      updated("2 0 obj\n<< /Type%\n/Pages /Kids [3 0 R] /Count 42 >>\nendobj\n"),
      updated(
        "9 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Length 37 >>\nstream\n2 0 << /Type /Pages /Count 9 >>\nendstream\nendobj\n",
      ),
      // Round 7: an orphan page, an indirect /Type on the live root, an unused root.
      rawPdf([catalog, "<< /Type /Pages /Kids [3 0 R] /Count 2 >>", page(2), page(2)]),
      rawPdf([catalog, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", page(2), page(2)]),
      rawPdf([
        catalog,
        "<< /Type 6 0 R /Kids [3 0 R] /Count 1 >>",
        page(2),
        "<< /Type /Pages /Kids [3 0 R 7 0 R] /Count 2 >>",
        "<< /Type /Pages /Kids [5 0 R] /Count 1 >>",
        "/Pages",
        page(4),
      ]),
      rawPdf([...base, "<< /Type /Pages /Kids [] /Count 1 >>"]),
      // Round 8: xref subsections, streams in the tree, linearization, a second startxref.
      edited("xref\n0 4\n0000000000 65535 f \n", "xref\n1 3\n"),
      edited("xref\n0 4\n", "xref\n1 4\n"),
      edited("0000000000 65535 f", "0000000000 65535 n"),
      rawPdf([asStream(catalog), Arr.getUnsafe(base, 1), page(2)]),
      rawPdf([catalog, asStream(Arr.getUnsafe(base, 1)), page(2)]),
      rawPdf([catalog, Arr.getUnsafe(base, 1), asStream(page(2))]),
      rawPdf([...base, "<< /Linearized 1 /L 1000 /N 1 >>"]),
      rawPdf([catalog, Arr.getUnsafe(base, 1), "<< /Type /Page /Parent 2 0 R % startxref 0\n>>"]),
      rawPdf([...base, "<< /Length 9 >>\nstream\nstartxref\nendstream"]),
    ];
  };

  it("never counts other than PDF.js, on its own corpus and on every PDF counted above", () =>
    Effect.gen(function* () {
      // Its own corpus first, in pieces of a few sizes: each is then in `counted` too.
      Arr.forEach(corpus(), (bytes) => {
        Arr.forEach(bytes.byteLength < 64 * 1024 ? [1, 7, 4096] : [4096, 65_536], (piece) => {
          scanned(bytes, piece);
        });
      });

      const compared = yield* Effect.reduce(
        Arr.fromIterable(counted.values()),
        () => 0,
        (sum, { bytes, counts }) =>
          Effect.map(pdfJsPageCount(bytes), (pdfJs) => {
            Arr.forEach(Arr.fromIterable(counts), (count) => {
              assert.deepEqual(
                Option.some(count),
                pdfJs,
                `PDF.js reads ${Option.getOrNull(pdfJs)}`,
              );
            });

            return sum + counts.size;
          }),
      );

      // Not a check that passes by comparing nothing.
      assert.ok(compared >= 10, `${compared} counts compared with PDF.js`);
    }).pipe(Effect.runPromise));

  it("reads the file part of a form cut anywhere", () => {
    const pdf = syntheticPdf({ pages: 1 });
    const boundary = "----manualBoundary7MA4YWxk";
    const encoder = new TextEncoder();

    const head = encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="C:\\\\docs\\\\Guide.pdf"\r\nContent-Type: application/pdf\r\n\r\n`,
    );

    const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
    const body = new Uint8Array(head.byteLength + pdf.byteLength + tail.byteLength);

    body.set(head);
    body.set(pdf, head.byteLength);
    body.set(tail, head.byteLength + pdf.byteLength);

    Arr.forEach([1, 2, 3, 17, 100, body.byteLength], (piece) => {
      const parser = multipartFile(boundary);

      const out = Arr.flatMap(Arr.range(0, Math.ceil(body.byteLength / piece) - 1), (index) => {
        const pushed = parser.push(body.subarray(index * piece, (index + 1) * piece));

        assert.ok(Result.isSuccess(pushed));

        return pushed.success;
      });

      const joined = new Uint8Array(Arr.reduce(out, 0, (sum, part) => sum + part.byteLength));

      Arr.reduce(out, 0, (at, part) => {
        joined.set(part, at);

        return at + part.byteLength;
      });

      assert.ok(parser.finish().pipe(Result.isSuccess));
      assert.ok(samePdf(joined, pdf), `cut every ${piece} bytes`);
      assert.deepEqual(parser.filename(), Option.some("Guide.pdf"));
    });

    const empty = multipartFile(boundary);

    empty.push(encoder.encode(`--${boundary}--\r\n`));
    assert.ok(empty.finish().pipe(Result.isFailure));
  });
});

describe("a refused upload's rest", () => {
  /** A PDF body of `total` bytes, in 1 MiB reads: how much was read, and whether it was cut. */
  const streamed = (total: number) => {
    const chunk = new Uint8Array(MIB);
    const seen = { pulled: 0, cancelled: false };

    chunk.set(new TextEncoder().encode("%PDF-1.7\n"));

    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        const size = Math.min(MIB, total - seen.pulled);

        if (size <= 0) {
          controller.close();

          return;
        }

        seen.pulled += size;
        controller.enqueue(chunk.subarray(0, size));
      },
      cancel: () => {
        seen.cancelled = true;
      },
    });

    return { body, seen, total };
  };

  const oversized = (over: number) => streamed(LIMITS.pdfBytes + over);

  it("is read to its end when it is a little over, so the sender reads the 413", () =>
    inWorker(
      Effect.gen(function* () {
        const files = yield* PdfFiles;
        const near = oversized(3 * MIB);

        const refused = yield* files
          .receive(near.body, Option.none())
          .pipe(Effect.scoped, Effect.flip);

        // Cancelled mid-upload, workerd reset the connection before the sender read the answer.
        assert.equal(refused.code, "pdf_too_large");
        assert.deepEqual(near.seen, { pulled: near.total, cancelled: false });
      }),
    ));

  it("is drained too when the request is refused before its body is read (a used link's 401)", () =>
    Effect.gen(function* () {
      const near = streamed(5 * MIB);

      const request = new Request("http://manual.test/v1/files/x", {
        method: "PUT",
        body: near.body,
        duplex: "half",
      });

      yield* releaseUnread(request);

      assert.deepEqual(near.seen, { pulled: near.total, cancelled: false });
    }).pipe(Effect.runPromise));

  it("is let go by the drain's deadline, even when the sender stops and its cancel never settles", () =>
    Effect.gen(function* () {
      const asked = { cancel: false };

      const body = new ReadableStream<Uint8Array>({
        // The sender stops sending, and its side never finishes cancelling either.
        pull: () => Promise.withResolvers<void>().promise,
        cancel: () => {
          asked.cancel = true;

          return Promise.withResolvers<void>().promise;
        },
      });

      const started = performance.now();
      const settled = yield* settle(body.getReader()).pipe(Effect.timeoutOption("8 seconds"));
      const took = performance.now() - started;

      assert.ok(Option.isSome(settled), "the answer does not wait on the cancel");
      assert.ok(took < 6000, `let go after ${Math.round(took)} ms`);
      assert.equal(asked.cancel, true, "the cancel is still asked for");
    }).pipe(Effect.runPromise));

  it("is cut after a bounded read when it is far over", () =>
    inWorker(
      Effect.gen(function* () {
        const files = yield* PdfFiles;
        const far = oversized(40 * MIB);

        const refused = yield* files
          .receive(far.body, Option.none())
          .pipe(Effect.scoped, Effect.flip);

        assert.equal(refused.code, "pdf_too_large");
        assert.equal(far.seen.cancelled, true);
        assert.ok(far.seen.pulled < far.total, "not read to its end");
      }),
    ));
});

describe("PDF bytes received in tiny reads", () => {
  it("costs each byte one copy, and keeps the file whole", () =>
    inWorker(
      Effect.gen(function* () {
        const files = yield* PdfFiles;
        const pdf = syntheticPdf({ pages: 3, minBytes: 256 * 1024, seed: 9 });

        const body = new ReadableStream<Uint8Array>({
          start: (controller) => {
            Arr.forEach(Arr.range(0, pdf.byteLength - 1), (at) =>
              controller.enqueue(pdf.subarray(at, at + 1)),
            );
            controller.close();
          },
        });

        const started = performance.now();
        const received = yield* Effect.scoped(files.receive(body, Option.none()));

        // A list of pieces copied again with every read took minutes for this many reads.
        assert.ok(performance.now() - started < 20_000, "a quarter mebibyte in single bytes");
        assert.equal(received.sha256, sha256(pdf));
        assert.equal(received.byteLength, pdf.byteLength);
      }),
    ));
});
