import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Schema } from "effect";
import * as Arr from "effect/Array";
import { sha256 } from "manual/src/core/ids.ts";
import { readPdfIndependent } from "manual/test/fixtures/pdfRead.ts";
import {
  announcement,
  FileAnswer,
  LONG_PLAN,
  overHttp,
  parsed,
  refused,
  ReviewAnswer,
  ReviewedNotes,
  reviewRoutes,
  SubmitAnswer,
} from "manual/test/fixtures/reviews.ts";
import { Canvas } from "manual/test/fixtures/synth.ts";

import { call, mcpClient, provisioned } from "./fixtures/clients.ts";
import { run, runningStack, stateDirectory } from "./fixtures/stack.ts";

/** Pages 2, 6 and 11 of the plan, as the user counts them. */
const MARKED = [1, 5, 10];

const ONE = { concurrency: 1 } as const;

const Published = Schema.Struct({ documentId: Schema.String, revision: Schema.Finite });

const Pending = Schema.Struct({ annotations: Schema.Array(Schema.Unknown) });

const marked = (page: number) => {
  const canvas = new Canvas(351, 468);

  canvas.line(20, 20 + page * 10, 300, 60 + page * 10, 2);

  return canvas.png();
};

describe("Manual Cloud whole-plan review on workerd", () => {
  it("serves the review PDF from R2-backed renders, takes a review, and keeps it to its workspace", () =>
    run(
      Effect.gen(function* () {
        const directory = yield* stateDirectory;
        const url = yield* runningStack(directory);
        const spaceA = yield* provisioned(url, "Workspace A");
        const spaceB = yield* provisioned(url, "Workspace B");
        const agent = yield* mcpClient(url, spaceA.agent);
        const tablet = reviewRoutes(overHttp(url, spaceA.device));
        const other = reviewRoutes(overHttp(url, spaceB.device));

        const { data: published } = yield* call(
          agent,
          "manual_publish",
          { ...LONG_PLAN, projectKey: "locus" },
          Published,
        );

        const { reviewFile: file } = yield* Effect.flatMap(
          tablet.file(published.documentId, "latest"),
          (answer) => parsed(answer, FileAnswer),
        );

        assert.deepEqual([file.pageCount, file.pages.length], [12, 12]);

        const pdf = yield* tablet.pdf(file.documentId, file.revision);

        assert.equal(pdf.status, 200);
        assert.equal(pdf.headers.get("x-manual-sha256"), file.sha256);
        assert.equal(sha256(pdf.bytes), file.sha256, "the bytes the page map describes");
        assert.equal(pdf.bytes.byteLength, file.byteLength);

        const read = yield* readPdfIndependent(pdf.bytes);

        assert.equal(read.pageCount, 12);

        const again = yield* tablet.pdf(file.documentId, file.revision);

        assert.equal(sha256(again.bytes), file.sha256, "the same bytes twice");

        const foreign = yield* Effect.all(
          [
            Effect.flatMap(other.fileByHash(file.sha256), refused),
            Effect.flatMap(other.file(file.documentId, "latest"), refused),
          ],
          ONE,
        );

        assert.deepEqual(
          Arr.map(foreign, ({ code, status }) => [status, code]),
          [
            [404, "not_found"],
            [404, "not_found"],
          ],
        );

        const { review } = yield* Effect.flatMap(
          tablet.begin(announcement(file, "cloud-review-1", MARKED)),
          (answer) => parsed(answer, ReviewAnswer),
        );

        const uploads = yield* Effect.forEach(
          MARKED,
          (page) =>
            tablet.upload(review.id, page, {
              clientId: `cloud-review-1-p${page}`,
              image: marked(page),
              ink: `{"strokes":[[[${page},1],[2,3]]]}`,
            }),
          ONE,
        );

        assert.deepEqual(
          Arr.map(uploads, ({ status }) => status),
          [202, 202, 202],
        );

        const before = yield* call(agent, "manual_annotations", {}, Pending);

        assert.deepEqual(before.data.annotations, [], "nothing to read before Send");

        const fromB = yield* Effect.flatMap(other.submit(review.id), refused);

        assert.deepEqual([fromB.status, fromB.code], [404, "not_found"]);

        const sent = yield* Effect.flatMap(tablet.submit(review.id), (answer) =>
          parsed(answer, SubmitAnswer),
        );

        const replay = yield* Effect.flatMap(tablet.submit(review.id), (answer) =>
          parsed(answer, SubmitAnswer),
        );

        assert.deepEqual(
          [sent.replayed, replay.replayed, sent.review.prompts.length],
          [false, true, 3],
        );

        const notes = yield* call(agent, "manual_annotations", {}, ReviewedNotes);

        assert.deepEqual(
          Arr.map(notes.data.annotations, (note) => note.review?.page),
          MARKED,
        );
        assert.deepEqual(
          Arr.map(notes.images, (image) => sha256(image)),
          Arr.map(MARKED, (page) => sha256(marked(page))),
          "each page image, from R2",
        );

        const { data: updated } = yield* call(
          agent,
          "manual_update",
          {
            documentId: file.documentId,
            baseRevision: 1,
            sections: LONG_PLAN.sections,
            resolves: [review.id],
          },
          Published,
        );

        assert.equal(updated.revision, 2);

        const done = yield* Effect.flatMap(tablet.get(review.id), (answer) =>
          parsed(answer, ReviewAnswer),
        );

        assert.equal(done.review.resolvedRevision, 2);
      }),
    ));
});
