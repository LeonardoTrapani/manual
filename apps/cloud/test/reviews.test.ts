import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Clock, Effect, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import { sha256 } from "manual/src/core/ids.ts";
import { readPdfIndependent } from "manual/test/fixtures/pdfRead.ts";
import { decodePngRgba, inkRedPixels, isInkRed } from "manual/test/fixtures/pngDecode.ts";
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

const Updated = Schema.Struct({
  status: Schema.Literal("updated"),
  documentId: Schema.String,
  revision: Schema.Finite,
  merged: Schema.Boolean,
  sections: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
});

const Conflict = Schema.Struct({
  status: Schema.Literal("conflict"),
  currentRevision: Schema.Finite,
  conflicts: Schema.Array(Schema.Struct({ sectionId: Schema.String, reason: Schema.String })),
});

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
              ink: `{"coordSpace":"android_px","strokes":[{"width":6,"segments":[[[40,${200 + page}],[300,${200 + page}]]]}]}`,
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
        // Each page image comes from R2 with its stroke JSON drawn over it in red by resvg-wasm in
        // the renderer Worker, followed by its cropped black-on-white handwriting detail.
        const drawn = Arr.map(notes.images, decodePngRgba);
        const contexts = Arr.filter(drawn, (_, index) => index % 2 === 0);
        const details = Arr.filter(drawn, (_, index) => index % 2 === 1);

        assert.equal(drawn.length, MARKED.length * 2);
        assert.deepEqual(
          Arr.map(contexts, ({ height, width }) => [width, height]),
          Arr.map(MARKED, () => [351, 468]),
        );
        assert.ok(
          Arr.every(contexts, (image, index) => {
            const y = 200 + (MARKED[index] ?? 0);

            return isInkRed(image, 100, y) && isInkRed(image, 250, y) && !isInkRed(image, 100, 400);
          }),
          "the ink drawn red over each page",
        );
        assert.ok(
          Arr.every(
            details,
            (image) => image.width > 0 && image.height > 0 && inkRedPixels(image) === 0,
          ),
          "a black-on-white handwriting detail for each page",
        );

        const reread = yield* call(agent, "manual_annotations", { status: "all" }, ReviewedNotes);

        assert.deepEqual(
          Arr.map(reread.images, (image) => sha256(image)),
          Arr.map(notes.images, (image) => sha256(image)),
          "the cached composites, from R2",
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

  it("replays merged manual_update requests by canonical request_hash on workerd", () =>
    run(
      Effect.gen(function* () {
        const directory = yield* stateDirectory;
        const url = yield* runningStack(directory);
        const space = yield* provisioned(url, "Replay Space");
        const agent = yield* mcpClient(url, space.agent);
        const tablet = reviewRoutes(overHttp(url, space.device));

        const { data: doc } = yield* call(
          agent,
          "manual_publish",
          {
            projectKey: "locus",
            title: "Workerd Replay",
            sections: [
              { id: "sec-a", title: "Alpha", body: "Alpha v1." },
              { id: "sec-b", title: "Beta", body: "Beta v1." },
            ],
          },
          Published,
        );

        const { reviewFile: file1 } = yield* Effect.flatMap(
          tablet.file(doc.documentId, 1),
          (answer) => parsed(answer, FileAnswer),
        );

        const { review } = yield* Effect.flatMap(
          tablet.begin(announcement(file1, "cloud-replay-rvw", [0])),
          (answer) => parsed(answer, ReviewAnswer),
        );

        yield* tablet.upload(review.id, 0, {
          clientId: "cloud-replay-rvw-p0",
          image: marked(0),
        });
        yield* Effect.flatMap(tablet.submit(review.id), (answer) => parsed(answer, SubmitAnswer));
        yield* call(agent, "manual_annotations", { reviewId: review.id }, ReviewedNotes);

        // Rev 2 edits sec-b.
        const { data: rev2 } = yield* call(
          agent,
          "manual_update",
          {
            documentId: doc.documentId,
            baseRevision: 1,
            sections: [
              { id: "sec-a", title: "Alpha", body: "Alpha v1." },
              { id: "sec-b", title: "Beta", body: "Beta v2." },
            ],
            note: "Rev 2",
          },
          Updated,
        );

        assert.equal(rev2.revision, 2);

        // Rev 3 merges from baseRevision 1, adding a section without an id and resolving the review.
        const mergedArgs = {
          documentId: doc.documentId,
          baseRevision: 1,
          sections: [
            { id: "sec-a", title: "Alpha", body: "Alpha v3." },
            { id: "sec-b", title: "Beta", body: "Beta v1." },
            { title: "Gamma", body: "Added without id during merge." },
          ],
          resolves: [review.id],
          note: "Merged review fix",
        };

        const { data: rev3 } = yield* call(agent, "manual_update", mergedArgs, Updated);
        const { data: rev3Replay } = yield* call(agent, "manual_update", mergedArgs, Updated);

        assert.deepEqual([rev3.revision, rev3.merged], [3, true]);
        assert.deepEqual(rev3Replay, rev3);

        const gammaId = rev3.sections[2]?.id ?? "";

        // Rev 4 edits sec-a; a different request from base 1 that matches rev 3's merged output must conflict.
        const { data: rev4 } = yield* call(
          agent,
          "manual_update",
          {
            documentId: doc.documentId,
            baseRevision: 3,
            sections: [
              { id: "sec-a", title: "Alpha", body: "Alpha v4." },
              { id: "sec-b", title: "Beta", body: "Beta v2." },
              { id: gammaId, title: "Gamma", body: "Added without id during merge." },
            ],
            note: "Rev 4",
          },
          Updated,
        );

        assert.equal(rev4.revision, 4);

        const { data: conflict } = yield* call(
          agent,
          "manual_update",
          {
            documentId: doc.documentId,
            baseRevision: 1,
            sections: [
              { id: "sec-a", title: "Alpha", body: "Alpha v3." },
              { id: "sec-b", title: "Beta", body: "Beta v2." },
              { id: gammaId, title: "Gamma", body: "Added without id during merge." },
            ],
            note: "Merged review fix",
          },
          Conflict,
        );

        assert.equal(conflict.currentRevision, 4);
        assert.equal(conflict.conflicts[0]?.sectionId, "sec-a");

        // Replaying the original rev 3 request after rev 4 still returns rev 3 cleanly.
        const { data: rev3AfterRev4 } = yield* call(agent, "manual_update", mergedArgs, Updated);

        assert.deepEqual(rev3AfterRev4, rev3);
      }),
    ));

  it("finishes and records review metadata on workerd after a timed-out first tap (aborts do not reach the DO in local workerd)", () =>
    run(
      Effect.gen(function* () {
        const directory = yield* stateDirectory;
        const url = yield* runningStack(directory);
        const space = yield* provisioned(url, "Disconnect Space");
        const agent = yield* mcpClient(url, space.agent);
        const tablet = reviewRoutes(overHttp(url, space.device));

        const { data: doc } = yield* call(
          agent,
          "manual_publish",
          { ...LONG_PLAN, projectKey: "locus" },
          Published,
        );

        // Tap 1 times out on the client after 250 ms while the Durable Object is still measuring.
        const tap1 = yield* tablet.file(doc.documentId, 1).pipe(Effect.timeoutOption("250 millis"));

        assert.equal(
          Option.isNone(tap1),
          true,
          "first client request should time out while measuring",
        );

        // In local workerd, client aborts do not propagate to the Durable Object, so this verifies
        // that the measurement finishes and records end-to-end and that tap 2 hits the recorded
        // file. Actual abort survival is proved on Node in test/review-pdf-cold-cancel.test.ts;
        // Durable Object waitUntil stays wired in SpaceHost as protection for deploys.
        yield* Effect.sleep("8 seconds");

        const t0 = yield* Clock.currentTimeMillis;

        const { reviewFile } = yield* Effect.flatMap(tablet.file(doc.documentId, 1), (answer) =>
          parsed(answer, FileAnswer),
        );

        const tap2Ms = (yield* Clock.currentTimeMillis) - t0;

        assert.equal(reviewFile.pageCount, 12);
        assert.ok(
          tap2Ms < 2000,
          `expected tap 2 to hit the recorded review file (or join nearly-done work), took ${tap2Ms} ms`,
        );

        // Confirm the file is recorded by hash lookup as well.
        const byHash = yield* Effect.flatMap(tablet.fileByHash(reviewFile.sha256), (answer) =>
          parsed(answer, FileAnswer),
        );

        assert.equal(byHash.reviewFile.sha256, reviewFile.sha256);
      }),
    ));

  it("handles concurrent cold requests for the same plan and two distinct plans on workerd", () =>
    run(
      Effect.gen(function* () {
        const directory = yield* stateDirectory;
        const url = yield* runningStack(directory);
        const space = yield* provisioned(url, "Concurrent Space");
        const agent = yield* mcpClient(url, space.agent);
        const tablet = reviewRoutes(overHttp(url, space.device));

        const { data: planA } = yield* call(
          agent,
          "manual_publish",
          { ...LONG_PLAN, title: "Workerd Plan A", projectKey: "locus" },
          Published,
        );

        const { data: planB } = yield* call(
          agent,
          "manual_publish",
          {
            projectKey: "locus",
            title: "Workerd Plan B",
            sections: [
              { id: "b-1", title: "Short One", body: "First short section." },
              { id: "b-2", title: "Short Two", body: "Second short section." },
            ],
          },
          Published,
        );

        // Concurrent cold requests for Plan A (single-flight) alongside distinct Plan B (serialized
        // to one measurement at a time per space on Cloudflare).
        const [a1, a2, b1] = yield* Effect.all(
          [
            Effect.flatMap(tablet.file(planA.documentId, 1), (answer) =>
              parsed(answer, FileAnswer),
            ),
            Effect.flatMap(tablet.file(planA.documentId, 1), (answer) =>
              parsed(answer, FileAnswer),
            ),
            Effect.flatMap(tablet.file(planB.documentId, 1), (answer) =>
              parsed(answer, FileAnswer),
            ),
          ],
          { concurrency: "unbounded" },
        );

        assert.equal(a1.reviewFile.pageCount, 12);
        assert.equal(a2.reviewFile.sha256, a1.reviewFile.sha256);
        assert.equal(a2.reviewFile.byteLength, a1.reviewFile.byteLength);
        assert.equal(b1.reviewFile.pageCount, 2);

        const [byHashA, byHashB] = yield* Effect.all(
          [
            Effect.flatMap(tablet.fileByHash(a1.reviewFile.sha256), (answer) =>
              parsed(answer, FileAnswer),
            ),
            Effect.flatMap(tablet.fileByHash(b1.reviewFile.sha256), (answer) =>
              parsed(answer, FileAnswer),
            ),
          ],
          ONE,
        );

        assert.equal(byHashA.reviewFile.documentId, planA.documentId);
        assert.equal(byHashB.reviewFile.documentId, planB.documentId);
      }),
    ));
});
