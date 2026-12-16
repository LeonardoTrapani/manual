import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Order, Schema, type Scope } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import {
  announcement,
  FileAnswer,
  LONG_PLAN,
  overHttp,
  parsed,
  ReviewAnswer,
  ReviewedNotes,
  reviewRoutes,
  SubmitAnswer,
} from "./fixtures/reviews.ts";
import { Canvas } from "./fixtures/synth.ts";
import { readZipIndependent } from "./fixtures/zipRead.ts";
import { startHarness, tool, type Harness } from "./helpers.ts";

/**
 * Reviews across versions of Manual: a database from before them, a backup with them, and a backup
 * made before they existed.
 */

const FIXTURES = `${import.meta.dirname}/fixtures`;

/** The two annotations the version 7 fixtures hold: the first is open, the second resolved. */
const V7_NOTES = ["ann_9TEy2rbpbR-2", "ann_nUut3l0lrLMy"];

const V7_OPEN = ["ann_9TEy2rbpbR-2"];

const MARKED = [1, 5, 10];

const ONE = { concurrency: 1 } as const;

const Published = Schema.Struct({ documentId: Schema.String, revision: Schema.Int });

const Noted = Schema.Struct({
  annotations: Schema.Array(Schema.Struct({ id: Schema.String })),
  reviews: Schema.Array(Schema.Struct({ id: Schema.String })),
});

const BackupFile = Schema.Struct({ file: Schema.Struct({ url: Schema.String }) });

const RestoreUpload = Schema.Struct({ upload: Schema.Struct({ url: Schema.String }) });

const ReviewColumns = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    review_id: Schema.NullOr(Schema.String),
    review_page: Schema.NullOr(Schema.Int),
  }),
);

const marked = (page: number) => {
  const canvas = new Canvas(351, 468);

  canvas.line(30, 30 + page * 10, 300, 90 + page * 10, 2);

  return canvas.png();
};

const run = <A, E>(
  program: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient | FileSystem.FileSystem>,
) =>
  program.pipe(
    Effect.scoped,
    Effect.provide([FetchHttpClient.layer, NodeServices.layer]),
    Effect.runPromise,
  );

/** Puts the database of a Manual of version 7 where a new Manual will open it. */
const versionSevenDatabase = (dataDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const sql = yield* fs.readFileString(`${FIXTURES}/workspace-v7.sql`);

    yield* fs.makeDirectory(dataDir, { recursive: true });

    const db = new DatabaseSync(`${dataDir}/manual.sqlite`);

    db.exec(sql);
    db.close();
  }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);

/** A Manual that is closed again when the test ends. */
const started = (options: Parameters<typeof startHarness>[0] = {}) =>
  Effect.acquireRelease(
    Effect.promise(() => startHarness({ host: "none", ...options })),
    (h) => Effect.promise(() => h.close()),
  );

const called = <S extends Schema.Top & Schema.Decoder<unknown>>(
  h: Harness,
  name: string,
  args: Readonly<Record<string, Schema.Json>>,
  schema: S,
) =>
  Effect.promise(() => tool(h, name, args)).pipe(
    Effect.flatMap(({ data }) =>
      Schema.decodeUnknownEffect(schema, { onExcessProperty: "ignore" })(data),
    ),
  );

const reviewColumns = (h: Harness) =>
  Schema.decodeUnknownEffect(ReviewColumns)(
    h.app.db.all("SELECT id, review_id, review_page FROM prompts ORDER BY id"),
  );

const tableNames = (h: Harness) =>
  Arr.map(
    h.app.db.all<{ readonly name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'review%' ORDER BY name",
    ),
    ({ name }) => name,
  );

/** Publishes the launch plan and sends a review of three of its pages. */
const reviewedPlan = (h: Harness) =>
  Effect.gen(function* () {
    const tablet = reviewRoutes(overHttp(h.url, h.deviceToken));

    const { documentId } = yield* called(
      h,
      "manual_publish",
      { ...LONG_PLAN, projectKey: "locus" },
      Published,
    );

    const file = yield* Effect.flatMap(tablet.file(documentId, "latest"), (answer) =>
      parsed(answer, FileAnswer),
    ).pipe(Effect.map(({ reviewFile }) => reviewFile));

    const send = (clientId: string, pages: ReadonlyArray<number>) =>
      Effect.gen(function* () {
        const { review } = yield* Effect.flatMap(
          tablet.begin(announcement(file, clientId, pages)),
          (answer) => parsed(answer, ReviewAnswer),
        );

        yield* Effect.forEach(
          pages,
          (page) =>
            tablet.upload(review.id, page, {
              clientId: `${clientId}-p${page}`,
              image: marked(page),
            }),
          ONE,
        );

        return review;
      });

    const sent = yield* send("backup-sent", MARKED);

    const { review } = yield* Effect.flatMap(tablet.submit(sent.id), (answer) =>
      parsed(answer, SubmitAnswer),
    );

    const unsent = yield* send("backup-unsent", [3]);

    return { file, review, unsent };
  });

const backupOf = (h: Harness) =>
  Effect.gen(function* () {
    const { file } = yield* called(h, "manual_backup", {}, BackupFile);
    const response = yield* HttpClient.execute(HttpClientRequest.get(file.url));

    const bytes = yield* response.arrayBuffer;

    return new Uint8Array(bytes);
  });

const restore = (h: Harness, zip: Uint8Array) =>
  Effect.gen(function* () {
    const { upload } = yield* called(h, "manual_restore", {}, RestoreUpload);

    const response = yield* HttpClient.execute(
      HttpClientRequest.bodyUint8Array(HttpClientRequest.put(upload.url), zip, "application/zip"),
    );

    return response.status;
  });

describe("reviews across versions of Manual", () => {
  it("opens a version 7 database, keeps its notes, and reviews its plan", () =>
    run(
      Effect.gen(function* () {
        const h = yield* started({ seed: versionSevenDatabase });

        const version = h.app.db.get<{ readonly v: number }>(
          "SELECT max(version) AS v FROM schema_version",
        );

        assert.equal(version?.v, 8);
        assert.deepEqual(tableNames(h), ["review_files", "review_pages", "reviews"]);
        const columns = yield* reviewColumns(h);

        assert.deepEqual(
          columns,
          Arr.map(V7_NOTES, (id) => ({ id, review_id: null, review_page: null })),
        );

        const notes = yield* called(h, "manual_annotations", {}, Noted);

        assert.deepEqual(
          Arr.map(notes.annotations, ({ id }) => id),
          V7_OPEN,
        );
        assert.deepEqual(notes.reviews, []);

        const tablet = reviewRoutes(overHttp(h.url, h.deviceToken));

        const old = yield* Effect.flatMap(tablet.file("doc_3qCBrrRFan3G", 1), (answer) =>
          parsed(answer, FileAnswer),
        );

        assert.equal(old.reviewFile.title, "Plan from version 7");
        assert.ok(old.reviewFile.pageCount >= 1);
      }),
    ));

  it("backs up submitted reviews with their pages, leaves out the unsent one, and restores them", () =>
    run(
      Effect.gen(function* () {
        const source = yield* started();
        const { file, review } = yield* reviewedPlan(source);
        const zip = yield* backupOf(source);
        const entries = readZipIndependent(zip);
        const records = new TextDecoder().decode(entries.get("data/reviews.ndjson")?.bytes);

        assert.equal(Arr.filter(Str.split("\n")(records), Str.isNonEmpty).length, 1);
        assert.ok(Str.includes(review.id)(records));
        assert.ok(!Str.includes("backup-unsent")(records), "an unsent review stays on its server");

        const target = yield* started();
        const status = yield* restore(target, zip);

        assert.equal(status, 200);
        assert.deepEqual(
          Arr.map(target.app.db.all("SELECT id, state FROM reviews"), (row) => ({ ...row })),
          [{ id: review.id, state: "submitted" }],
        );
        assert.equal(target.app.db.all("SELECT * FROM review_pages").length, 0);

        const restored = yield* reviewColumns(target);
        assert.deepEqual(
          Arr.map(restored, ({ review_id, review_page }) => [review_id, review_page]),
          Arr.map(
            Arr.sort(
              Arr.map(review.prompts, ({ id }, index) => ({ id, page: MARKED[index] })),
              Order.mapInput(Order.String, ({ id }: { readonly id: string }) => id),
            ),
            ({ page }) => [review.id, page],
          ),
        );

        const notes = yield* called(target, "manual_annotations", {}, ReviewedNotes);

        assert.deepEqual(
          Arr.map(notes.annotations, (note) => note.review?.page),
          MARKED,
          "one review, in page order",
        );
        assert.deepEqual(
          Arr.map(notes.reviews, ({ annotationIds, id }) => [id, annotationIds]),
          [[review.id, Arr.map(review.prompts, ({ id }) => id)]],
        );

        const updated = yield* called(
          target,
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
      }),
    ));

  it("restores a backup made before reviews existed", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const zip = yield* fs.readFile(`${FIXTURES}/workspace-v7.zip`);
        const h = yield* started();
        const status = yield* restore(h, zip);

        assert.equal(status, 200);
        const columns = yield* reviewColumns(h);

        assert.deepEqual(
          columns,
          Arr.map(V7_NOTES, (id) => ({ id, review_id: null, review_page: null })),
        );
        assert.equal(h.app.db.all("SELECT * FROM reviews").length, 0);

        const notes = yield* called(h, "manual_annotations", {}, Noted);

        assert.deepEqual(
          Arr.map(notes.annotations, ({ id }) => id),
          V7_OPEN,
        );
        assert.deepEqual(notes.reviews, []);
      }),
    ));
});
