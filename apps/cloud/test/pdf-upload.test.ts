import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Str from "effect/String";
import { sha256 } from "manual/src/core/ids.ts";
import { syntheticPdf } from "manual/test/fixtures/pdfs.ts";

import { call, decoded, deviceGet, mcpClient, operator, provisioned } from "./fixtures/clients.ts";
import { run, runningStack, stateDirectory } from "./fixtures/stack.ts";

const MIB = 1024 * 1024;

const UploadLink = Schema.Struct({
  becomes: Schema.Struct({ title: Schema.String, revision: Schema.Finite }),
  upload: Schema.Struct({ url: Schema.String }),
  picker: Schema.Struct({ url: Schema.String }),
});

const Uploaded = Schema.Struct({
  documentId: Schema.String,
  revision: Schema.Finite,
  sha256: Schema.String,
  byteLength: Schema.Finite,
  pageCount: Schema.NullOr(Schema.Finite),
});

const PdfReviewFile = Schema.Struct({
  reviewFile: Schema.Struct({
    kind: Schema.Literal("pdf"),
    revision: Schema.Finite,
    sha256: Schema.String,
    pageCount: Schema.NullOr(Schema.Finite),
    pdf: Schema.String,
  }),
});

const Documents = Schema.Struct({
  documents: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })),
});

const TokenIssued = Schema.Struct({ id: Schema.String, token: Schema.String });

const Refusal = Schema.Struct({ error: Schema.Struct({ code: Schema.String }) });

/** The same link, routed to another workspace: `…/v1/files/<secret>.<space>`. */
const inSpace = (link: string, space: string) => {
  const url = new URL(link);
  const parts = Str.split(".")(url.pathname);

  url.pathname = `${Arr.join(Arr.dropRight(parts, 1), ".")}.${space}`;

  return url.toString();
};

const send = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.execute(request);
    const bytes = yield* response.arrayBuffer;

    return {
      status: response.status,
      headers: new Headers(response.headers),
      bytes: new Uint8Array(bytes),
    };
  });

const put = (url: string, body: Uint8Array) =>
  send(HttpClientRequest.bodyUint8Array(HttpClientRequest.put(url), body, "application/pdf"));

const codeOf = (answer: { readonly status: number; readonly bytes: Uint8Array<ArrayBuffer> }) =>
  Effect.map(decoded(answer, Refusal), ({ error }) => [answer.status, error.code] as const);

describe("Manual Cloud PDF documents on workerd", () => {
  it("takes a 5 MiB PDF by raw PUT into R2, serves it unchanged, keeps v1 after v2, and refuses foreign, used and revoked links", () =>
    run(
      Effect.gen(function* () {
        const directory = yield* stateDirectory;
        const url = yield* runningStack(directory);
        const spaceA = yield* provisioned(url, "Workspace A");
        const spaceB = yield* provisioned(url, "Workspace B");
        const agent = yield* mcpClient(url, spaceA.agent);
        const v1 = syntheticPdf({ pages: 36, minBytes: 5 * MIB, seed: 11 });

        const { data: link } = yield* call(
          agent,
          "manual_upload_pdf",
          { title: "Field guide", projectKey: "locus" },
          UploadLink,
        );

        // The picker page, through the gateway.
        const picker = yield* send(HttpClientRequest.get(link.picker.url));

        assert.equal(picker.status, 200);
        assert.match(picker.headers.get("content-security-policy") ?? "", /default-src 'none'/u);
        assert.match(new TextDecoder().decode(picker.bytes), /type="file"/u);

        // Another workspace's address for the same secret is no link at all.
        const foreign = yield* Effect.flatMap(
          put(inSpace(link.upload.url, spaceB.space), v1),
          codeOf,
        );

        assert.deepEqual(foreign, [401, "unauthorized"]);

        // Refusals leave nothing behind, and the link usable.
        const refused = yield* Effect.forEach(
          [
            send(HttpClientRequest.make("DELETE")(link.upload.url)),
            put(link.upload.url, new Uint8Array(0)),
            put(link.upload.url, new TextEncoder().encode(Str.repeat(1500)("not a pdf "))),
            put(link.upload.url, syntheticPdf({ pages: 2, encrypted: true })),
            send(
              HttpClientRequest.bodyStream(
                HttpClientRequest.put(link.upload.url),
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
          [422, "pdf_encrypted"],
          [413, "pdf_too_large"],
        ]);

        const sent = yield* put(link.upload.url, v1);

        assert.equal(sent.status, 201, new TextDecoder().decode(sent.bytes));

        const first = yield* decoded(sent, Uploaded);

        assert.deepEqual(
          [first.revision, first.pageCount, first.byteLength, first.sha256],
          [1, 36, v1.byteLength, sha256(v1)],
        );

        const reused = yield* Effect.flatMap(put(link.upload.url, v1), codeOf);

        assert.deepEqual(reused, [401, "unauthorized"]);

        // Only a plugin that asks for PDFs sees one; workspace B sees nothing of it.
        const listedOld = yield* Effect.flatMap(
          deviceGet(url, spaceA.device, "/documents"),
          (answer) => decoded(answer, Documents),
        );

        const listed = yield* Effect.flatMap(
          deviceGet(url, spaceA.device, "/documents?kinds=plan,pdf"),
          (answer) => decoded(answer, Documents),
        );

        const listedB = yield* Effect.flatMap(
          deviceGet(url, spaceB.device, "/documents?kinds=plan,pdf"),
          (answer) => decoded(answer, Documents),
        );

        assert.ok(!Arr.some(listedOld.documents, ({ id }) => id === first.documentId));
        assert.ok(
          Arr.some(listed.documents, ({ id, kind }) => id === first.documentId && kind === "pdf"),
        );
        assert.ok(!Arr.some(listedB.documents, ({ id }) => id === first.documentId));

        const { reviewFile } = yield* Effect.flatMap(
          deviceGet(url, spaceA.device, `/documents/${first.documentId}/revisions/latest/review`),
          (answer) => decoded(answer, PdfReviewFile),
        );

        assert.equal(reviewFile.sha256, first.sha256);

        const original = yield* send(
          HttpClientRequest.get(`${url}${reviewFile.pdf}`).pipe(
            HttpClientRequest.bearerToken(spaceA.device),
          ),
        );

        assert.equal(original.status, 200);
        assert.equal(original.headers.get("x-manual-sha256"), first.sha256);
        assert.equal(sha256(original.bytes), sha256(v1), "the tablet gets the uploaded bytes");

        // v2 by a second agent, whose links die with it.
        const issued = yield* operator(url, "POST", `/spaces/${spaceA.space}/agent-tokens`, {
          name: "second agent",
        });

        const second = yield* decoded(issued, TokenIssued);
        const secondAgent = yield* mcpClient(url, second.token);
        const v2 = syntheticPdf({ pages: 36, minBytes: MIB, seed: 12 });

        const { data: next } = yield* call(
          secondAgent,
          "manual_upload_pdf",
          { documentId: first.documentId, baseRevision: 1, note: "Label moved" },
          UploadLink,
        );

        const { data: revoking } = yield* call(
          secondAgent,
          "manual_upload_pdf",
          { title: "Never stored", projectKey: "locus" },
          UploadLink,
        );

        assert.deepEqual(next.becomes, { title: "Field guide", revision: 2 });

        const revised = yield* Effect.flatMap(put(next.upload.url, v2), (answer) =>
          decoded(answer, Uploaded),
        );

        assert.equal(revised.revision, 2);

        const revoked = yield* operator(
          url,
          "DELETE",
          `/spaces/${spaceA.space}/credentials/${second.id}`,
        );

        assert.equal(revoked.status, 204);

        const afterRevoke = yield* Effect.flatMap(put(revoking.upload.url, v2), codeOf);

        assert.deepEqual(afterRevoke, [401, "unauthorized"]);

        const keptV1 = yield* deviceGet(
          url,
          spaceA.device,
          `/documents/${first.documentId}/revisions/1/original.pdf`,
        );

        assert.equal(sha256(keptV1.bytes), sha256(v1), "v1 stays as it was");
      }),
    ));
});
