import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Effect, Option, Schema, type Scope } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Str from "effect/String";

import { sha256 } from "../src/core/ids.ts";
import { jsonText } from "../src/core/json.ts";
import { modernPost } from "./fixtures/modern.ts";
import { syntheticPdf } from "./fixtures/pdfs.ts";
import { decodePngRgba, inkRedPixels } from "./fixtures/pngDecode.ts";
import {
  overHttp,
  parsed,
  refused,
  ReviewAnswer,
  ReviewedNotes,
  reviewRoutes,
  SubmitAnswer,
  type Answer,
} from "./fixtures/reviews.ts";
import { Canvas } from "./fixtures/synth.ts";
import { rewriteBackup } from "./fixtures/backupZip.ts";
import { readZipIndependent } from "./fixtures/zipRead.ts";
import { startHarness, tool, type Harness } from "./helpers.ts";

/**
 * A review of a PDF: of one the agent handed over, which Manual keeps, and of one that never left
 * the tablet, of which Manual only ever gets the pages the user confirmed sending.
 */

const ONE = { concurrency: 1 } as const;

const UploadLink = Schema.Struct({ upload: Schema.Struct({ url: Schema.String }) });

const Uploaded = Schema.Struct({
  documentId: Schema.String,
  revision: Schema.Int,
  sha256: Schema.String,
  pageCount: Schema.NullOr(Schema.Int),
});

const Detail = Schema.Struct({
  documentId: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  sessionId: Schema.String,
});

const Notes = Schema.Struct({
  annotations: Schema.Array(
    Schema.Struct({ id: Schema.String, status: Schema.optional(Schema.String) }),
  ),
});

const BackupFile = Schema.Struct({ file: Schema.Struct({ url: Schema.String }) });

const RestoreUpload = Schema.Struct({ upload: Schema.Struct({ url: Schema.String }) });

const ToolError = Schema.Struct({ error: Schema.String });

const Erasure = Schema.Struct({
  reviewId: Schema.String,
  documentId: Schema.String,
  revision: Schema.Int,
  cleared: Schema.Array(Schema.Int),
});

const Erasures = Schema.Struct({ erasures: Erasure.pipe(Schema.Array, Schema.optional) });

const ModernResult = Schema.Struct({
  result: Schema.Struct({
    resultType: Schema.Literal("complete"),
    content: Schema.Array(
      Schema.Struct({
        type: Schema.String,
        text: Schema.optional(Schema.String),
        data: Schema.optional(Schema.String),
      }),
    ),
  }),
});

/** A page as the tablet renders it: the PDF's own size, here US Letter at 2x, with a circle. */
const circled = (page: number) => {
  const canvas = new Canvas(612, 792);

  canvas.line(80, 100 + page * 20, 300, 100 + page * 20, 3);
  canvas.line(80, 140 + page * 20, 300, 140 + page * 20, 3);

  return canvas.png();
};

const inkOf = (page: number) => `{"strokes":[[[${page},1],[2,3]]]}`;

/** The texts of a tool answer, which the agent reads besides its JSON. */
const textsOf = (result: {
  readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
}) =>
  Arr.join(
    Arr.map(
      Arr.filter(result.content, (item) => item.type === "text"),
      (item) => item.text ?? "",
    ),
    "\n",
  );

describe("a review of a PDF", () => {
  let h: Harness;

  beforeEach(() =>
    startHarness({}).then((started) => {
      h = started;
    }),
  );

  afterEach(() => h.close());

  const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient>) =>
    program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.runPromise);

  const called = <S extends Schema.Top & Schema.Decoder<unknown>>(
    on: Harness,
    name: string,
    args: Readonly<Record<string, Schema.Json>>,
    schema: S,
  ) =>
    Effect.promise(() => tool(on, name, args)).pipe(
      Effect.flatMap(({ data }) =>
        Schema.decodeUnknownEffect(schema, { onExcessProperty: "ignore" })(data),
      ),
    );

  const tablet = (on: Harness = h) => overHttp(on.url, on.deviceToken);

  const routes = (on: Harness = h) => reviewRoutes(tablet(on));

  const uploadPdf = (args: Readonly<Record<string, Schema.Json>>, bytes: Uint8Array) =>
    Effect.gen(function* () {
      const { upload } = yield* called(h, "manual_upload_pdf", args, UploadLink);

      const response = yield* HttpClient.execute(
        HttpClientRequest.bodyUint8Array(
          HttpClientRequest.put(upload.url),
          bytes,
          "application/pdf",
        ),
      );

      const text = yield* response.text;

      assert.equal(response.status, 201, text);

      return yield* Schema.decodeEffect(Schema.fromJsonString(Uploaded))(text);
    });

  /** Sends one page at the PDF's own size, not Nomad's. */
  const sendPage = (reviewId: string, page: number, clientId: string) =>
    Effect.gen(function* () {
      const meta = yield* jsonText({ clientId, page: { width: 612, height: 792 } });
      const form = new FormData();

      form.set("meta", meta);
      form.set("image", new Blob([new Uint8Array(circled(page))], { type: "image/png" }), "p.png");
      form.set("ink", inkOf(page));

      const answer = yield* tablet()(`/v1/device/reviews/${reviewId}/pages/${page}`, {
        method: "POST",
        form,
      });

      assert.ok(
        answer.status === 202 || answer.status === 200,
        new TextDecoder().decode(answer.bytes),
      );
    });

  const begin = (body: Readonly<Record<string, Schema.Json>>) => routes().begin(body);

  const review = (body: Readonly<Record<string, Schema.Json>>, pages: ReadonlyArray<number>) =>
    Effect.gen(function* () {
      const answer = yield* begin(body);

      assert.equal(answer.status, 201, new TextDecoder().decode(answer.bytes));

      const begun = yield* parsed(answer, ReviewAnswer);

      yield* Effect.forEach(
        pages,
        (page) => sendPage(begun.review.id, page, `${String(body["clientId"])}-p${page}`),
        ONE,
      );

      return yield* Effect.flatMap(routes().submit(begun.review.id), (answer) =>
        parsed(answer, SubmitAnswer),
      );
    });

  const announced = (
    clientId: string,
    pages: ReadonlyArray<number>,
    extra: Readonly<Record<string, Schema.Json>>,
  ) => ({
    clientId,
    createdAt: "2026-12-18T10:00:00Z",
    pages: Arr.map(pages, (page) => ({ page, clientId: `${clientId}-p${page}` })),
    ...extra,
  });

  const codeOf = (answer: Answer) =>
    Effect.map(refused(answer), ({ status, code }) => [status, code]);

  it("leaves an indirect page count to the tablet, so the review of a one-page PDF begins", () =>
    run(
      Effect.gen(function* () {
        // `/Count 4 0 R` points at object 4: it is no count of 4 pages, however it is spaced.
        const references = ["4 0 R", `4${Str.repeat(17)(" ")}0 R`, "4 % elsewhere\n0 R"];

        const begun = yield* Effect.forEach(
          references,
          (count, index) =>
            Effect.gen(function* () {
              const pdf = syntheticPdf({ pages: 1, count, seed: 30 + index });
              const uploaded = yield* uploadPdf({ title: "Indirect", projectKey: "locus" }, pdf);

              const answer = yield* begin(
                announced(`indirect-${index}`, [0], {
                  documentId: uploaded.documentId,
                  revision: 1,
                  fileSha256: uploaded.sha256,
                  pageCount: 1,
                }),
              );

              return [uploaded.pageCount, answer.status];
            }),
          ONE,
        );

        assert.deepEqual(begun, [
          [null, 201],
          [null, 201],
          [null, 201],
        ]);
      }),
    ));

  it("reviews a handed-over PDF by its page numbers and resolves the notes with version 2", () =>
    run(
      Effect.gen(function* () {
        const v1 = syntheticPdf({ pages: 4, seed: 3 });
        const first = yield* uploadPdf({ title: "Field guide", projectKey: "locus" }, v1);

        assert.equal(first.pageCount, 4);

        const of = { documentId: first.documentId, revision: 1 };

        // A tablet that finds the file by its bytes learns it is this document, not a local PDF.
        const byHash = yield* routes().fileByHash(first.sha256);
        const byHashText = new TextDecoder().decode(byHash.bytes);

        assert.equal(byHash.status, 200, byHashText);
        assert.ok(Str.includes(`"documentId":"${first.documentId}"`)(byHashText), byHashText);
        assert.ok(Str.includes('"kind":"pdf"')(byHashText), byHashText);

        // The file must be the one Manual has, and both sides must count the same pages.
        const wrongFile = yield* Effect.flatMap(
          begin(announced("wrong-file", [1], { ...of, fileSha256: Str.repeat(64)("0") })),
          codeOf,
        );

        const wrongCount = yield* Effect.flatMap(
          begin(announced("wrong-count", [1], { ...of, fileSha256: first.sha256, pageCount: 5 })),
          codeOf,
        );

        const bothKinds = yield* Effect.flatMap(
          begin(
            announced("both-kinds", [1], {
              ...of,
              fileSha256: first.sha256,
              source: "local",
              title: "x",
              pageCount: 4,
            }),
          ),
          codeOf,
        );

        assert.deepEqual(wrongFile, [409, "review_file_unknown"]);
        assert.deepEqual(wrongCount, [409, "page_count_mismatch"]);
        assert.deepEqual(bothKinds, [422, "invalid_review"]);

        const { review: sent } = yield* review(
          announced("guide-v1", [1, 3], { ...of, fileSha256: first.sha256, pageCount: 4 }),
          [1, 3],
        );

        assert.equal(sent.state, "submitted");
        assert.deepEqual(sent.expected, [1, 3]);
        assert.deepEqual(sent.cleared, []);
        assert.deepEqual(
          Arr.map(sent.prompts, (prompt) => prompt.sectionId),
          [null, null],
        );

        const answer = yield* Effect.promise(() => tool(h, "manual_annotations", {}));
        const read = yield* Schema.decodeUnknownEffect(ReviewedNotes)(answer.data);
        const ids = Arr.map(sent.prompts, (prompt) => prompt.id);

        assert.deepEqual(
          read.annotations,
          Arr.map([1, 3], (page, index) => ({
            id: ids[index] ?? "",
            review: {
              id: sent.id,
              page,
              pageCount: 4,
              pages: [1, 3],
              unreadable: [],
            },
          })),
        );

        const said = textsOf(answer.result);

        assert.ok(Str.includes('"Field guide" v1')(said), said);
        assert.ok(
          Arr.some(answer.result.content, (item: { type: string }) => item.type === "image"),
          "each page reaches the agent as an image with its ink",
        );

        // Version 2 answers the review: the notes are resolved by the upload itself.
        const v2 = yield* uploadPdf(
          { documentId: first.documentId, baseRevision: 1, resolves: [sent.id] },
          syntheticPdf({ pages: 4, seed: 4 }),
        );

        assert.equal(v2.revision, 2);

        const after = yield* Effect.flatMap(routes().get(sent.id), (got) =>
          parsed(got, ReviewAnswer),
        );

        assert.equal(after.review.resolvedRevision, 2);
      }),
    ));

  it("erases only pages that had ink, and wakes the agent for an erasure alone until it is answered", () =>
    run(
      Effect.gen(function* () {
        const v1 = syntheticPdf({ pages: 3, seed: 11 });
        const first = yield* uploadPdf({ title: "Erased guide", projectKey: "locus" }, v1);
        const of = { documentId: first.documentId, revision: 1, fileSha256: first.sha256 };

        const Refused = Schema.Struct({
          error: Schema.Struct({
            code: Schema.String,
            message: Schema.String,
            details: Schema.Struct({ pages: Schema.Array(Schema.Int) }),
          }),
        });

        const refusal = (body: Readonly<Record<string, Schema.Json>>) =>
          Effect.flatMap(begin(body), (answer) =>
            Effect.map(parsed(answer, Refused), ({ error }) => [answer.status, error] as const),
          );

        const Sessions = Schema.Struct({
          sessions: Schema.Array(
            Schema.Struct({ sessionId: Schema.String, pendingAnnotations: Schema.Int }),
          ),
        });

        const pendingOf = (sessionId: string) =>
          Effect.map(called(h, "manual_list", {}, Sessions), ({ sessions }) =>
            Arr.findFirst(sessions, (entry) => entry.sessionId === sessionId).pipe(
              Option.map((entry) => entry.pendingAnnotations),
            ),
          );

        const erasuresOf = (args: Readonly<Record<string, Schema.Json>>) =>
          Effect.flatMap(
            Effect.promise(() => tool(h, "manual_annotations", args)),
            ({ data }) => Schema.decodeUnknownEffect(Erasures)(data),
          ).pipe(Effect.map(({ erasures }) => Arr.map(erasures ?? [], (e) => e.reviewId)));

        // Nothing was marked yet: the tablet hears which page, and sends the review without it.
        const never = yield* refusal(
          announced("erase-never", [], { ...of, cleared: [{ page: 1 }] }),
        );

        assert.deepEqual(never, [
          422,
          {
            code: "invalid_cleared",
            message: "Page 2 had no earlier marks from this tablet to erase",
            details: { pages: [1] },
          },
        ]);

        const { review: marked } = yield* review(announced("erase-marked", [0, 1], of), [0, 1]);

        yield* Effect.promise(() => tool(h, "manual_annotations", {}));

        const some = yield* refusal(
          announced("erase-some", [], { ...of, cleared: [{ page: 1 }, { page: 2 }] }),
        );

        assert.deepEqual(some[1].details.pages, [2]);

        // An erasure alone: one event that names the review, and one unread note until it is read.
        const { review: erasing } = yield* review(
          announced("erase-alone", [], { ...of, cleared: [{ page: 1 }] }),
          [],
        );

        const [event] = h.app.db.sql
          .exec<{ readonly name: string; readonly data_json: string }>(
            "SELECT name, data_json FROM events ORDER BY seq DESC LIMIT 1",
          )
          .toArray();

        const data = yield* Schema.decodeEffect(
          Schema.fromJsonString(
            Schema.Struct({ annotationId: Schema.String, pendingAnnotations: Schema.Int }),
          ),
          { onExcessProperty: "ignore" },
        )(event?.data_json ?? "");

        assert.equal(event?.name, "annotation.created");
        const unread = yield* pendingOf(marked.sessionId);

        assert.deepEqual(data, { annotationId: erasing.id, pendingAnnotations: 1 });
        assert.deepEqual(unread, Option.some(1));

        // Erased already: nothing left to erase on that page.
        const twice = yield* refusal(
          announced("erase-twice", [], { ...of, cleared: [{ page: 1 }] }),
        );

        assert.equal(twice[1].code, "invalid_cleared");

        // Read once; after an interrupted turn `unresolved` gives it again, but not behind `after`.
        const firstRead = yield* erasuresOf({});
        const secondRead = yield* erasuresOf({});
        const readAll = yield* pendingOf(marked.sessionId);
        const recovered = yield* erasuresOf({ status: "unresolved" });
        const behind = Arr.head(marked.prompts).pipe(Option.map((prompt) => prompt.id));
        const paged = yield* erasuresOf({ status: "all", after: Option.getOrThrow(behind) });

        assert.deepEqual(firstRead, [erasing.id]);
        assert.deepEqual(secondRead, []);
        assert.deepEqual(readAll, Option.some(0));
        assert.deepEqual(recovered, [erasing.id]);
        assert.deepEqual(paged, []);

        // A newer revision answers it.
        yield* uploadPdf(
          { documentId: first.documentId, baseRevision: 1, resolves: [marked.id] },
          syntheticPdf({ pages: 3, seed: 12 }),
        );

        const answered = yield* erasuresOf({ status: "unresolved" });
        const history = yield* erasuresOf({ status: "all" });

        assert.deepEqual(answered, []);
        assert.deepEqual(history, [erasing.id]);
      }),
    ));

  it("counts the erasures an answer leaves out, and continues them in the order they were sent", () =>
    run(
      Effect.gen(function* () {
        const pdf = syntheticPdf({ pages: 2, seed: 41 });
        const uploaded = yield* uploadPdf({ title: "Many erasures", projectKey: "locus" }, pdf);
        const of = { documentId: uploaded.documentId, revision: 1, fileSha256: uploaded.sha256 };

        yield* review(announced("many-marked", [0], of), [0]);
        yield* Effect.promise(() => tool(h, "manual_annotations", {}));

        const { review: erasing } = yield* review(
          announced("many-erase-00", [], { ...of, cleared: [{ page: 0 }] }),
          [],
        );

        // 50 more like it, each submitted after the one before.
        const ids = Arr.map(Arr.range(1, 50), (index) => `${erasing.id}x${index}`);

        h.app.db.sql.exec("CREATE TEMP TABLE erasure_copy AS SELECT * FROM reviews WHERE 0");
        Arr.forEach(ids, (id, index) => {
          h.app.db.sql.exec("DELETE FROM erasure_copy");
          h.app.db.sql.exec(
            "INSERT INTO erasure_copy SELECT * FROM reviews WHERE id = ?",
            erasing.id,
          );
          h.app.db.sql.exec(
            `UPDATE erasure_copy SET id = ?, client_id = ?,
               submitted_seq = (SELECT last FROM review_sequence) + 1`,
            id,
            `many-erase-${index + 1}`,
          );
          h.app.db.sql.exec("UPDATE review_sequence SET last = last + 1");
          h.app.db.sql.exec("INSERT INTO reviews SELECT * FROM erasure_copy");
        });

        const Page = Schema.Struct({
          erasures: Erasure.pipe(Schema.Array, Schema.optional),
          erasuresNext: Schema.optional(Schema.String),
          remaining: Schema.Int,
        });

        const page = (args: Readonly<Record<string, Schema.Json>>) =>
          Effect.flatMap(
            Effect.promise(() => tool(h, "manual_annotations", args)),
            (answer) =>
              Effect.map(
                Schema.decodeUnknownEffect(Page, { onExcessProperty: "ignore" })(answer.data),
                (decoded) => ({
                  ids: Arr.map(decoded.erasures ?? [], (erasure) => erasure.reviewId),
                  next: decoded.erasuresNext,
                  remaining: decoded.remaining,
                  text: textsOf(answer.result),
                }),
              ),
          );

        const everyId = [erasing.id, ...ids];
        const first = yield* page({});
        const second = yield* page({});

        assert.deepEqual(first.ids, Arr.take(everyId, 50));
        assert.equal(first.remaining, 1);
        assert.equal(first.next, undefined);
        assert.ok(Str.includes("1 more erasures: call manual_annotations again")(first.text));
        assert.deepEqual([second.ids, second.remaining], [Arr.drop(everyId, 50), 0]);

        // History continues behind the last erasure it gave.
        const history = yield* page({ status: "all" });
        const rest = yield* page({ status: "all", after: history.next ?? "" });

        assert.deepEqual(
          [history.ids, history.remaining, history.next],
          [Arr.take(everyId, 50), 1, everyId[49]],
        );
        assert.deepEqual(
          [rest.ids, rest.remaining, rest.next],
          [Arr.drop(everyId, 50), 0, undefined],
        );
      }),
    ));

  it("resolves a local PDF's review with a new PDF in its own session, once its pages were read", () =>
    run(
      Effect.gen(function* () {
        const local = {
          source: "local",
          title: "Pocket guide",
          pageCount: 4,
          fileSha256: Str.repeat(64)("e"),
        } as const;

        const { review: sent } = yield* review(announced("local-answer", [0, 2], local), [0, 2]);
        const answer = syntheticPdf({ pages: 4, seed: 31 });

        const putWith = (args: Readonly<Record<string, Schema.Json>>) =>
          Effect.gen(function* () {
            const { upload } = yield* called(h, "manual_upload_pdf", args, UploadLink);

            const response = yield* HttpClient.execute(
              HttpClientRequest.bodyUint8Array(
                HttpClientRequest.put(upload.url),
                answer,
                "application/pdf",
              ),
            );

            return { status: response.status, text: yield* response.text };
          });

        const revised = { title: "Pocket guide, revised", resolves: [sent.id] };

        // Unread pages still stop it, and another session is no answer to it.
        const unread = yield* putWith({ ...revised, sessionId: sent.sessionId });

        assert.equal(unread.status, 422, unread.text);
        assert.ok(Str.includes("review_unread")(unread.text), unread.text);

        yield* Effect.promise(() =>
          tool(h, "manual_annotations", { reviewId: sent.id, includePageImages: true }),
        );

        const elsewhere = yield* putWith({ ...revised, projectKey: "locus" });

        assert.equal(elsewhere.status, 422, elsewhere.text);
        assert.ok(Str.includes("invalid_resolves")(elsewhere.text), elsewhere.text);

        // As the skill says: a new document in the review's own session, resolving it.
        const done = yield* putWith({ ...revised, sessionId: sent.sessionId });

        assert.equal(done.status, 201, done.text);

        const open = h.app.db.sql
          .exec("SELECT 1 FROM prompts WHERE review_id = ? AND status != 'resolved'", sent.id)
          .toArray();

        assert.equal(open.length, 0);
      }),
    ));

  it("files a local PDF's review in a session of its own, by the file, and says what was shared", () =>
    run(
      Effect.gen(function* () {
        const local = {
          source: "local",
          title: "Field guide",
          pageCount: 36,
          fileSha256: Str.repeat(64)("a"),
        } as const;

        const { pageCount: _count, ...uncounted } = local;

        const noCount = yield* Effect.flatMap(
          begin(announced("no-count-local", [1], uncounted)),
          codeOf,
        );

        assert.deepEqual(noCount, [422, "invalid_review"]);

        const { review: first } = yield* review(announced("local-first", [1], local), [1]);

        const detail = yield* called(h, "manual_list", { documentId: first.documentId }, Detail);

        assert.equal(detail.kind, "local");
        assert.equal(detail.title, "Field guide");
        assert.equal(first.revision, 1);
        assert.equal(first.pageCount, 36);

        const answer = yield* Effect.promise(() => tool(h, "manual_annotations", {}));
        const said = textsOf(answer.result);

        assert.ok(Str.includes('"Field guide" (local PDF)')(said), said);
        assert.ok(Str.includes("they confirmed sending only these pages")(said), said);
        assert.ok(Str.includes("Manual never had the PDF itself")(said), said);

        // Its notes are answered in the document's session: the agent cannot export the file.
        const exported = yield* called(
          h,
          "manual_export",
          { documentId: first.documentId, format: "pdf" },
          ToolError,
        );

        assert.equal(exported.error, "local_document");

        // The same file again is the same document, renamed if the tablet calls it otherwise now;
        // the page erased since is said so.
        const { review: second } = yield* review(
          announced("local-second", [2], {
            ...local,
            title: "Field guide (field copy)",
            cleared: [{ page: 1 }],
          }),
          [2],
        );

        assert.equal(second.documentId, first.documentId);
        assert.equal(second.sessionId, first.sessionId);
        assert.deepEqual(second.cleared, [{ page: 1 }]);
        assert.equal(second.source, "local");
        assert.equal(second.title, "Field guide (field copy)");

        const renamed = yield* called(h, "manual_list", { documentId: first.documentId }, Detail);

        assert.equal(renamed.title, "Field guide (field copy)");

        const again = yield* Effect.promise(() => tool(h, "manual_annotations", {}));
        const erased = textsOf(again.result);

        assert.ok(Str.includes("Erased pages 2")(erased), erased);

        // Another file is another document.
        const { review: other } = yield* review(
          announced("local-third", [0], { ...local, fileSha256: Str.repeat(64)("b") }),
          [0],
        );

        assert.notEqual(other.documentId, first.documentId);

        // Erasing a page and marking nothing else still reaches the agent, once.
        const { review: erasing } = yield* review(
          announced("local-erasing", [], { ...local, cleared: [{ page: 2 }] }),
          [],
        );

        assert.equal(erasing.state, "submitted");
        assert.deepEqual(erasing.prompts, []);

        const told = yield* Effect.promise(() => tool(h, "manual_annotations", {}));
        const toldErasures = yield* Schema.decodeUnknownEffect(Erasures)(told.data);
        const toldText = textsOf(told.result);

        assert.deepEqual(toldErasures.erasures, [
          {
            reviewId: erasing.id,
            documentId: first.documentId,
            revision: 1,
            cleared: [2],
          },
        ]);
        assert.ok(Str.includes("the user erased pages 3")(toldText), toldText);

        const later = yield* Effect.promise(() => tool(h, "manual_annotations", {}));
        const laterErasures = yield* Schema.decodeUnknownEffect(Erasures)(later.data);

        assert.equal(laterErasures.erasures, undefined);
      }),
    ));

  it("hands a PDF over and shows its inked pages through MCP 2026-07-28 too", () =>
    run(
      Effect.gen(function* () {
        const post = modernPost(h.url, h.agentToken);

        const asked = yield* post({
          method: "tools/call",
          params: {
            name: "manual_upload_pdf",
            arguments: { title: "Modern guide", projectKey: "locus" },
          },
        });

        const link = yield* Schema.decodeEffect(Schema.fromJsonString(ModernResult))(asked.text);
        const linkText = link.result.content[0]?.text ?? "";
        const { upload } = yield* Schema.decodeEffect(Schema.fromJsonString(UploadLink))(linkText);
        const v1 = syntheticPdf({ pages: 2, seed: 7 });

        const response = yield* HttpClient.execute(
          HttpClientRequest.bodyUint8Array(
            HttpClientRequest.put(upload.url),
            v1,
            "application/pdf",
          ),
        );

        const uploadedText = yield* response.text;
        const uploaded = yield* Schema.decodeEffect(Schema.fromJsonString(Uploaded))(uploadedText);

        assert.equal(response.status, 201);

        yield* review(
          announced("modern-review", [1], {
            documentId: uploaded.documentId,
            revision: 1,
            fileSha256: uploaded.sha256,
          }),
          [1],
        );

        const read = yield* post({
          method: "tools/call",
          params: { name: "manual_annotations", arguments: {} },
        });

        const notes = yield* Schema.decodeEffect(Schema.fromJsonString(ModernResult))(read.text);
        const images = Arr.filter(notes.result.content, (item) => item.type === "image");

        assert.equal(images.length, 2, "context page + black-on-white handwriting detail");

        const composite = decodePngRgba(Buffer.from(images[0]?.data ?? "", "base64"));
        const detail = decodePngRgba(Buffer.from(images[1]?.data ?? "", "base64"));

        assert.deepEqual([composite.width, composite.height], [612, 792]);
        assert.ok(inkRedPixels(composite) > 0, "the ink is drawn over the page in red");
        assert.equal(inkRedPixels(detail), 0, "the detail image is black-on-white");
        assert.ok(detail.width > 0 && detail.height > 0);
      }),
    ));

  /** The bytes of this harness's workspace backup. */
  const backupZip = (on: Harness) =>
    Effect.gen(function* () {
      const { file } = yield* called(on, "manual_backup", {}, BackupFile);
      const answer = yield* HttpClient.execute(HttpClientRequest.get(file.url));
      const buffer = yield* answer.arrayBuffer;

      return new Uint8Array(buffer);
    });

  /** Restores `zip` into a fresh workspace: its status, its answer, and that workspace. */
  const restoredInto = (zip: Uint8Array) =>
    Effect.gen(function* () {
      const target = yield* Effect.promise(() => startHarness({}));

      yield* Effect.addFinalizer(() => Effect.promise(() => target.close()));

      const { upload } = yield* called(target, "manual_restore", {}, RestoreUpload);

      const answer = yield* HttpClient.execute(
        HttpClientRequest.bodyUint8Array(HttpClientRequest.put(upload.url), zip, "application/zip"),
      );

      return { status: answer.status, text: yield* answer.text, target };
    });

  it("refuses a backup whose PDF pieces are reordered: same length, other bytes", () =>
    run(
      Effect.gen(function* () {
        const pdf = syntheticPdf({ pages: 2, minBytes: 9 * 1024 * 1024, seed: 21 });

        yield* uploadPdf({ title: "Pieces", projectKey: "locus" }, pdf);

        const zip = yield* backupZip(h);
        const entries = readZipIndependent(zip);
        const path = "data/pdf_files.ndjson";
        const text = new TextDecoder().decode(entries.get(path)?.bytes);

        const row = yield* Schema.decodeEffect(
          Schema.fromJsonString(Schema.Struct({ chunks: Schema.Array(Schema.String) })),
        )(Str.trim(text));

        assert.equal(row.chunks.length, 3);

        const inOrder = yield* jsonText(row.chunks);
        const reversed = yield* jsonText([...row.chunks].reverse());
        const reordered = Str.replace(inOrder, reversed)(text);

        const tampered = yield* rewriteBackup(zip, {
          [path]: new TextEncoder().encode(reordered),
        });

        const { status, text: answer, target } = yield* restoredInto(tampered);

        assert.equal(status, 422, answer);
        assert.ok(Str.includes("digest_mismatch")(answer), answer);
        assert.equal(target.app.db.sql.exec("SELECT 1 FROM pdf_files").toArray().length, 0);
      }),
    ));

  it("refuses a local review whose digest is not one, and backs up a row written before that", () =>
    run(
      Effect.gen(function* () {
        const local = {
          source: "local",
          title: "Pocket notes",
          pageCount: 3,
        };

        const refused = yield* Effect.flatMap(
          begin(announced("bad-digest", [0], { ...local, fileSha256: "bad" })),
          codeOf,
        );

        assert.deepEqual(refused, [422, "invalid_review"]);
        assert.equal(h.app.db.sql.exec("SELECT 1 FROM local_files").toArray().length, 0);

        // A row from before the check: the backup leaves it out, and still restores.
        yield* review(
          announced("good-digest", [0], { ...local, fileSha256: Str.repeat(64)("d") }),
          [0],
        );
        h.app.db.sql.exec("UPDATE local_files SET sha256 = 'bad'");

        const zip = yield* backupZip(h);
        const { status, text, target } = yield* restoredInto(zip);

        assert.equal(status, 200, text);
        assert.equal(target.app.db.sql.exec("SELECT 1 FROM local_files").toArray().length, 0);
        assert.equal(
          target.app.db.sql.exec("SELECT 1 FROM documents WHERE kind = 'local'").toArray().length,
          1,
          "the local document stays",
        );
      }),
    ));

  it("lists erasures in the order they were submitted in, over either MCP version", () =>
    run(
      Effect.gen(function* () {
        const pdf = syntheticPdf({ pages: 2, seed: 43 });
        const uploaded = yield* uploadPdf({ title: "Erasure order", projectKey: "locus" }, pdf);
        const of = { documentId: uploaded.documentId, revision: 1, fileSha256: uploaded.sha256 };

        yield* review(announced("erasure-order-marked", [0, 1], of), [0, 1]);
        yield* Effect.promise(() => tool(h, "manual_annotations", {}));

        const begun = (clientId: string, page: number) =>
          Effect.flatMap(begin(announced(clientId, [], { ...of, cleared: [{ page }] })), (answer) =>
            parsed(answer, ReviewAnswer),
          );

        // Page 0's erasure is begun first and submitted last.
        const { review: erasingFirst } = yield* begun("erasure-order-a", 0);
        const { review: erasingSecond } = yield* begun("erasure-order-b", 1);

        yield* routes().submit(erasingSecond.id);
        yield* routes().submit(erasingFirst.id);

        const args = { status: "all" };

        const legacy = yield* Effect.flatMap(
          Effect.promise(() => tool(h, "manual_annotations", args)),
          ({ data }) => Schema.decodeUnknownEffect(Erasures)(data),
        );

        const modern = yield* Effect.flatMap(
          modernPost(
            h.url,
            h.agentToken,
          )({ method: "tools/call", params: { name: "manual_annotations", arguments: args } }),
          ({ text }) =>
            Effect.flatMap(
              Schema.decodeEffect(Schema.fromJsonString(ModernResult))(text),
              (answer) =>
                Schema.decodeEffect(Schema.fromJsonString(Erasures))(
                  answer.result.content[0]?.text ?? "",
                ),
            ),
        );

        for (const { erasures } of [legacy, modern]) {
          assert.deepEqual(
            Arr.map(erasures ?? [], (erasure) => erasure.reviewId),
            [erasingSecond.id, erasingFirst.id],
          );
        }
      }),
    ));

  it("restores the order reviews were submitted in, even when their times are equal", () =>
    run(
      Effect.gen(function* () {
        const pocket = {
          source: "local",
          title: "Order notes",
          pageCount: 4,
          fileSha256: Str.repeat(64)("b"),
        } as const;

        const begun = (clientId: string, page: number) =>
          Effect.gen(function* () {
            const { review: started } = yield* Effect.flatMap(
              begin(announced(clientId, [page], pocket)),
              (answer) => parsed(answer, ReviewAnswer),
            );

            yield* sendPage(started.id, page, `${clientId}-p${page}`);

            return started.id;
          });

        const submitted = (id: string) =>
          Effect.map(routes().submit(id), (answer) => {
            assert.equal(answer.status, 200, new TextDecoder().decode(answer.bytes));
          });

        // A is begun first, B is submitted first, and both in the same millisecond.
        const first = yield* begun("order-a-0001", 0);
        const second = yield* begun("order-b-0001", 1);

        yield* submitted(second);
        yield* submitted(first);
        h.app.db.sql.exec(
          "UPDATE reviews SET submitted_at = 1765000000000 WHERE state = 'submitted'",
        );

        const orderOf = (on: Harness) =>
          Arr.map(
            on.app.db.sql
              .exec<{ readonly client_id: string }>(
                "SELECT client_id FROM reviews WHERE state = 'submitted' ORDER BY submitted_seq",
              )
              .toArray(),
            (row) => row.client_id,
          );

        assert.deepEqual(orderOf(h), ["order-b-0001", "order-a-0001"]);

        const zip = yield* backupZip(h);
        const { status, text, target } = yield* restoredInto(zip);

        assert.equal(status, 200, text);
        assert.deepEqual(orderOf(target), ["order-b-0001", "order-a-0001"]);
      }),
    ));

  it("backs up and restores PDF documents byte for byte, with their reviews", () =>
    run(
      Effect.gen(function* () {
        const v1 = syntheticPdf({ pages: 5, minBytes: 9 * 1024 * 1024, seed: 9 });
        const first = yield* uploadPdf({ title: "Big guide", projectKey: "locus" }, v1);

        yield* review(
          announced("pdf-review", [0, 4], {
            documentId: first.documentId,
            revision: 1,
            fileSha256: first.sha256,
          }),
          [0, 4],
        );

        const pocket = {
          source: "local",
          title: "Pocket notes",
          pageCount: 12,
          fileSha256: Str.repeat(64)("c"),
        } as const;

        // Page 6 has ink first, so that the next review may say it was erased.
        yield* review(announced("local-before", [5], pocket), [5]);

        const { review: localReview } = yield* review(
          announced("local-review", [2], { ...pocket, cleared: [{ page: 5 }] }),
          [2],
        );

        const { file } = yield* called(h, "manual_backup", {}, BackupFile);

        const zip = yield* Effect.flatMap(
          HttpClient.execute(HttpClientRequest.get(file.url)),
          (r) => Effect.map(r.arrayBuffer, (buffer) => new Uint8Array(buffer)),
        );

        const paths = Arr.fromIterable(readZipIndependent(zip).keys());
        const pieces = Arr.filter(paths, (path) => /^blobs\/.+\.pdf$/u.test(path));

        assert.equal(pieces.length, 3, "9 MiB is kept in three 4 MiB pieces");
        assert.ok(Arr.contains(paths, "data/pdf_files.ndjson"));
        assert.ok(Arr.contains(paths, "data/local_files.ndjson"));

        const target = yield* Effect.promise(() => startHarness({}));

        yield* Effect.addFinalizer(() => Effect.promise(() => target.close()));

        const { upload } = yield* called(target, "manual_restore", {}, RestoreUpload);

        const restored = yield* HttpClient.execute(
          HttpClientRequest.bodyUint8Array(
            HttpClientRequest.put(upload.url),
            zip,
            "application/zip",
          ),
        );

        const restoredText = yield* restored.text;

        assert.equal(restored.status, 200, restoredText);

        const original = yield* tablet(target)(
          `/v1/device/documents/${first.documentId}/revisions/1/original.pdf`,
        );

        assert.equal(original.status, 200);
        assert.equal(original.bytes.byteLength, v1.byteLength);
        assert.equal(sha256(original.bytes), sha256(v1));

        const pdfDoc = yield* called(
          target,
          "manual_list",
          { documentId: first.documentId },
          Detail,
        );

        const localDoc = yield* called(
          target,
          "manual_list",
          { documentId: localReview.documentId },
          Detail,
        );

        assert.equal(pdfDoc.kind, "pdf");
        assert.equal(localDoc.kind, "local");

        // Restored reviews have places in the submission order, which the counter is past.
        const [order] = target.app.db.sql
          .exec<{ readonly unnumbered: number; readonly behind: number }>(
            `SELECT (SELECT count(*) FROM reviews WHERE state = 'submitted' AND submitted_seq IS NULL) AS unnumbered,
                  (SELECT count(*) FROM reviews WHERE submitted_seq > (SELECT last FROM review_sequence)) AS behind`,
          )
          .toArray();

        assert.deepEqual({ ...order }, { unnumbered: 0, behind: 0 });

        const answer = yield* Effect.promise(() => tool(target, "manual_annotations", {}));
        const notes = yield* Schema.decodeUnknownEffect(Notes)(answer.data);
        const said = textsOf(answer.result);

        assert.equal(notes.annotations.length, 4);
        assert.ok(Str.includes('"Pocket notes" (local PDF)')(said), said);
        assert.ok(Str.includes("Erased pages 6")(said), said);
      }),
    ));
});
