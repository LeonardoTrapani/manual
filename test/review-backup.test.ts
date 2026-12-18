import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Option, Order, Predicate, Schema, type Scope } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import type { PlatformError } from "effect/PlatformError";
import * as Str from "effect/String";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { canonicalJson } from "../src/core/ids.ts";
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
import { MIGRATION_RECORDS } from "./fixtures/sqlite.ts";
import { rewriteBackup } from "./fixtures/backupZip.ts";
import { readZipIndependent } from "./fixtures/zipRead.ts";
import { startHarness, tool, type Harness } from "./helpers.ts";
import { first } from "../src/core/sql.ts";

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

/** Notes as an agent reads them, with their ink: text, length only, or unreadable. */
const NotedInk = Schema.Struct({
  annotations: Schema.Array(Schema.Struct({ id: Schema.String, ink: Schema.Unknown })),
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

/** Puts the database a Manual dumped, as `read` gives it, where a new Manual will open it. */
const databaseOf =
  (read: (fs: FileSystem.FileSystem) => Effect.Effect<string, PlatformError>) =>
  (dataDir: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const sql = yield* read(fs);

      yield* fs.makeDirectory(dataDir, { recursive: true });

      const db = new DatabaseSync(`${dataDir}/manual.sqlite`);

      db.exec(sql);
      db.close();
    }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);

/** The database of a Manual of version 7, before reviews. */
const versionSevenDatabase = databaseOf((fs) => fs.readFileString(`${FIXTURES}/workspace-v7.sql`));

/** The database of the PDF release (version 13): PDF reviews, a local PDF, an erased page, long ink. */
const versionThirteenDatabase = databaseOf((fs) =>
  fs.readFileString(`${FIXTURES}/workspace-v13.sql`),
);

/**
 * The database of the PDF review fixes (version 14): besides version 13's, an unread erasure-only
 * review, damaged ink, pairing failures and a plugin version.
 */
const versionFourteenDatabase = databaseOf((fs) =>
  fs.readFileString(`${FIXTURES}/workspace-v14.sql`),
);

/**
 * The database of c96ba77 (version 15): besides version 14's, reviews submitted in another order
 * than begun, numbered in the order they were submitted in, and an erasure an agent read.
 */
const versionFifteenDatabase = databaseOf((fs) =>
  fs.readFileString(`${FIXTURES}/workspace-v15.sql`),
);

/** Each submitted review by its place in the order they were submitted in. */
const submissionOf = (h: Harness) =>
  Arr.map(
    h.app.db.sql
      .exec<{ readonly client_id: string; readonly submitted_seq: number }>(
        "SELECT client_id, submitted_seq FROM reviews WHERE state = 'submitted' ORDER BY submitted_seq",
      )
      .toArray(),
    ({ client_id, submitted_seq }) => [client_id, submitted_seq] as const,
  );

/** Erasure-only reviews the agent has not seen: what wakes it. */
const UNSEEN_ERASURES = `SELECT id FROM reviews
  WHERE state = 'submitted' AND expected_json = '[]' AND cleared_json != '[]'
    AND erasures_seen_at IS NULL ORDER BY id`;

const unseenErasuresOf = (h: Harness) =>
  Arr.map(h.app.db.sql.exec<{ readonly id: string }>(UNSEEN_ERASURES).toArray(), ({ id }) => id);

/** Erasure-only reviews an agent has read: they wake it no more. */
const seenErasuresOf = (h: Harness) =>
  Arr.map(
    h.app.db.sql
      .exec<{ readonly id: string }>(
        `SELECT id FROM reviews
          WHERE state = 'submitted' AND expected_json = '[]' AND cleared_json != '[]'
            AND erasures_seen_at IS NOT NULL ORDER BY id`,
      )
      .toArray(),
    ({ id }) => id,
  );

/** What a backup carries of a space, by content: blobs by their digest, not their id. */
const KEPT = {
  prompts: `SELECT p.id, p.session_id, p.document_id, p.revision, p.kind, p.meta_json, p.ink_json,
                   p.status, p.review_id, p.review_page, i.sha256 AS image, g.sha256 AS page
              FROM prompts p LEFT JOIN blobs i ON i.id = p.image_blob_id
                             LEFT JOIN blobs g ON g.id = p.page_blob_id
             ORDER BY p.id`,
  reviews: `SELECT id, state, document_id, session_id, revision, file_sha256, page_count,
                   pages_map_json, expected_json, unreadable_json, cleared_json, submitted_at
              FROM reviews ORDER BY id`,
  pdfFiles: `SELECT f.document_id, f.revision, f.sha256, f.byte_length, f.page_count, f.filename,
                    c.part, b.sha256 AS chunk
               FROM pdf_files f JOIN pdf_chunks c USING (document_id, revision)
                                JOIN blobs b ON b.id = c.blob_id
              ORDER BY f.document_id, f.revision, c.part`,
  localFiles: "SELECT document_id, sha256, page_count FROM local_files ORDER BY document_id",
  revisions:
    "SELECT document_id, revision, source_json, resolves_json FROM revisions ORDER BY document_id, revision",
} as const;

const keptOf = (h: Harness) =>
  Arr.map(Rec.values(KEPT), (query) =>
    Arr.map(h.app.db.sql.exec(query).toArray(), (row) => ({ ...row })),
  );

/** A Manual that is closed again when the test ends. */
const started = (options: Parameters<typeof startHarness>[0] = {}) =>
  Effect.acquireRelease(
    Effect.promise(() => startHarness({ ...options })),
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
    h.app.db.sql.exec("SELECT id, review_id, review_page FROM prompts ORDER BY id").toArray(),
  );

const tableNames = (h: Harness) =>
  Arr.map(
    h.app.db.sql
      .exec<{ readonly name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'review%' ORDER BY name",
      )
      .toArray(),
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

const JsonRow = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

/** The rows of one `data/*.ndjson` entry of a backup. */
const ndjsonRows = (entries: ReturnType<typeof readZipIndependent>, path: string) =>
  Effect.forEach(
    Arr.filter(Str.split("\n")(new TextDecoder().decode(entries.get(path)?.bytes)), Str.isNonEmpty),
    (line) => Schema.decodeEffect(JsonRow)(line),
    ONE,
  );

const toNdjson = (rows: ReadonlyArray<Readonly<Record<string, Schema.Json>>>) =>
  new TextEncoder().encode(
    `${Arr.join(
      Arr.map(rows, (row) => canonicalJson(row)),
      "\n",
    )}\n`,
  );

describe("reviews across versions of Manual", () => {
  it("opens a version 7 database, keeps its notes, and reviews its plan", () =>
    run(
      Effect.gen(function* () {
        const h = yield* started({ seed: versionSevenDatabase });

        const version = first(
          h.app.db.sql.exec<{ readonly v: number }>("SELECT max(version) AS v FROM schema_version"),
        );

        assert.equal(version?.v, MIGRATION_RECORDS.length);
        assert.deepEqual(tableNames(h), [
          "review_files",
          "review_pages",
          "review_sequence",
          "reviews",
        ]);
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
          Arr.map(target.app.db.sql.exec("SELECT id, state FROM reviews").toArray(), (row) => ({
            ...row,
          })),
          [{ id: review.id, state: "submitted" }],
        );
        assert.equal(target.app.db.sql.exec("SELECT * FROM review_pages").toArray().length, 0);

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
        assert.equal(h.app.db.sql.exec("SELECT * FROM reviews").toArray().length, 0);

        const notes = yield* called(h, "manual_annotations", {}, Noted);

        assert.deepEqual(
          Arr.map(notes.annotations, ({ id }) => id),
          V7_OPEN,
        );
        assert.deepEqual(notes.reviews, []);
      }),
    ));

  it("backs up a space upgraded from the PDF release and restores its PDF reviews whole", () =>
    run(
      Effect.gen(function* () {
        const source = yield* started({ seed: versionThirteenDatabase });
        const kept = keptOf(source);
        const [prompts, reviews, pdfFiles, localFiles] = kept;

        // The upgraded space holds what the PDF release wrote: something to carry.
        assert.ok(
          Arr.some(
            prompts ?? [],
            ({ ink_json }) => Predicate.isString(ink_json) && ink_json.length > 20_000,
          ),
        );
        assert.ok(Arr.some(reviews ?? [], ({ cleared_json }) => cleared_json !== "[]"));
        assert.ok(Arr.isReadonlyArrayNonEmpty(pdfFiles ?? []));
        assert.ok(Arr.isReadonlyArrayNonEmpty(localFiles ?? []));

        const shown = yield* called(source, "manual_annotations", { status: "all" }, Noted);
        const zip = yield* backupOf(source);
        const target = yield* started();

        const status = yield* restore(target, zip);

        assert.equal(status, 200);
        assert.deepEqual(keptOf(target), kept);

        const restored = yield* called(target, "manual_annotations", { status: "all" }, Noted);

        assert.deepEqual(restored, shown);
      }),
    ));

  it("backs up a space upgraded from the review fixes and restores its reviews, erasures and long ink", () =>
    run(
      Effect.gen(function* () {
        const source = yield* started({ seed: versionFourteenDatabase });
        const [prompts, reviews, pdfFiles, localFiles] = keptOf(source);
        const unseen = unseenErasuresOf(source);

        // The upgraded space holds what the review fixes wrote: something to carry.
        assert.ok(
          Arr.some(
            prompts ?? [],
            ({ ink_json }) => Predicate.isString(ink_json) && ink_json.length > 20_000,
          ),
        );
        assert.ok(Arr.some(reviews ?? [], ({ expected_json }) => expected_json === "[]"));
        assert.ok(Arr.isReadonlyArrayNonEmpty(unseen), "an unread erasure-only review");
        assert.ok(Arr.isReadonlyArrayNonEmpty(pdfFiles ?? []));
        assert.ok(Arr.isReadonlyArrayNonEmpty(localFiles ?? []));

        const shown = yield* called(source, "manual_annotations", { status: "all" }, NotedInk);
        const inks = Arr.map(shown.annotations, ({ ink }) => ink);

        assert.ok(
          Arr.some(inks, (ink) => Predicate.hasProperty(ink, "unreadable")),
          "damaged ink answered, not refused",
        );
        assert.ok(
          Arr.some(inks, (ink) => Predicate.hasProperty(ink, "omitted")),
          "long ink by its length",
        );

        // A backup refuses ink that is not JSON (backup.ts, as at fc13716): mend it to carry the rest.
        source.app.db.sql.exec(
          `UPDATE prompts SET ink_json = '{"strokes":[]}' WHERE ink_json IS NOT NULL AND NOT json_valid(ink_json)`,
        );

        const kept = keptOf(source);
        const mended = yield* called(source, "manual_annotations", { status: "all" }, NotedInk);
        const zip = yield* backupOf(source);
        const target = yield* started();

        const status = yield* restore(target, zip);

        assert.equal(status, 200);
        assert.deepEqual(keptOf(target), kept);
        assert.deepEqual(unseenErasuresOf(target), unseen, "the erasure still unread");

        const restored = yield* called(target, "manual_annotations", { status: "all" }, NotedInk);

        assert.deepEqual(restored, mended);
      }),
    ));

  it("restores a space upgraded from c96ba77 in the order its reviews were submitted in and its erasures read or not, and an older backup by their times", () =>
    run(
      Effect.gen(function* () {
        const source = yield* started({ seed: versionFifteenDatabase });

        // A backup refuses ink that is not JSON (backup.ts, as at fc13716): mend it to carry the rest.
        source.app.db.sql.exec(
          `UPDATE prompts SET ink_json = '{"strokes":[]}' WHERE ink_json IS NOT NULL AND NOT json_valid(ink_json)`,
        );

        const order = submissionOf(source);
        const clientIds = Arr.map(order, ([clientId]) => clientId);

        // Begun first, submitted last: the order is not the rows'.
        assert.ok(
          clientIds.indexOf("v15-begun-second") < clientIds.indexOf("v15-begun-first"),
          Arr.join(clientIds, ", "),
        );
        assert.deepEqual(
          Arr.map(order, ([, seq]) => seq),
          Arr.range(1, order.length),
        );

        // One erasure an agent read, and one it did not: two reviews, each in its own set.
        const unseen = unseenErasuresOf(source);
        const seen = seenErasuresOf(source);

        assert.equal(unseen.length, 1);
        assert.equal(seen.length, 1);
        assert.notDeepEqual(unseen, seen);

        const zip = yield* backupOf(source);
        const target = yield* started();

        const restored = yield* restore(target, zip);

        assert.equal(restored, 200);
        assert.deepEqual(submissionOf(target), order, "the order kept, place for place");
        assert.deepEqual(unseenErasuresOf(target), unseen, "a read erasure wakes no agent again");
        assert.deepEqual(seenErasuresOf(target), seen);
        assert.deepEqual(
          Arr.map(target.app.db.sql.exec("SELECT last FROM review_sequence").toArray(), (row) => ({
            ...row,
          })),
          [{ last: order.length }],
          "the counter past every place",
        );

        // A backup from before reviews kept their place: the times they were submitted at decide.
        const entries = readZipIndependent(zip);
        const reviews = yield* ndjsonRows(entries, "data/reviews.ndjson");

        assert.ok(Arr.every(reviews, (row) => "submitted_seq" in row && "erasures_seen_at" in row));

        // A time that is not one is refused, as for the other times of a review.
        const misdated = yield* rewriteBackup(zip, {
          "data/reviews.ndjson": toNdjson(
            Arr.map(reviews, (row) =>
              row["erasures_seen_at"] === null ? row : { ...row, erasures_seen_at: "read" },
            ),
          ),
        });

        const misdatedTarget = yield* started();
        const refusedMisdated = yield* restore(misdatedTarget, misdated);

        assert.equal(refusedMisdated, 422);

        // One review's time moved past every other's: it comes last, whatever its place was.
        const latest = Math.max(...Arr.map(reviews, (row) => Number(row["submitted_at"])));

        const older = yield* rewriteBackup(zip, {
          "data/reviews.ndjson": toNdjson(
            Arr.map(reviews, (row) => {
              const { submitted_seq: _, erasures_seen_at: __, ...rest } = row;

              return row["client_id"] === "v15-local-1"
                ? { ...rest, submitted_at: latest + 1000 }
                : rest;
            }),
          ),
        });

        const byTime = Arr.map(
          [...Arr.filter(clientIds, (clientId) => clientId !== "v15-local-1"), "v15-local-1"],
          (clientId, index) => [clientId, index + 1] as const,
        );

        const fromOlder = yield* started();

        const restoredOlder = yield* restore(fromOlder, older);

        assert.equal(restoredOlder, 200);
        assert.deepEqual(submissionOf(fromOlder), byTime);
        // Such a backup never said which erasures were read: all of them come back unread.
        assert.deepEqual(seenErasuresOf(fromOlder), []);
        assert.deepEqual(unseenErasuresOf(fromOlder), Arr.sort([...unseen, ...seen], Order.String));
      }),
    ));

  it("restores a backup with fields of the removed T3 integration, and ignores them", () =>
    run(
      Effect.gen(function* () {
        const source = yield* started();

        yield* reviewedPlan(source);

        const zip = yield* backupOf(source);
        const entries = readZipIndependent(zip);
        const sessions = yield* ndjsonRows(entries, "data/sessions.ndjson");
        const prompts = yield* ndjsonRows(entries, "data/prompts.ndjson");

        // What a session and a note looked like while Manual woke T3 threads.
        const legacy = yield* rewriteBackup(zip, {
          "data/sessions.ndjson": toNdjson(
            Arr.map(sessions, (row) => ({
              ...row,
              thread_id: "thread-1",
              wake_pending: 1,
              wake_owner: "connector",
              agent_state: "busy",
            })),
          ),
          "data/prompts.ndjson": toNdjson(
            Arr.map(prompts, (row) => ({ ...row, status: "delivered", delivery_id: "dlv_1" })),
          ),
        });

        const target = yield* started();

        const status = yield* restore(target, legacy);

        assert.equal(status, 200);
        assert.deepEqual(
          Arr.map(
            target.app.db.sql
              .exec("SELECT thread_id, wake_pending, wake_owner, agent_state FROM sessions")
              .toArray(),
            (row) => ({ ...row }),
          ),
          Arr.map(sessions, () => ({
            thread_id: null,
            wake_pending: 0,
            wake_owner: null,
            agent_state: null,
          })),
        );

        const notes = yield* called(target, "manual_annotations", {}, Noted);

        assert.equal(notes.reviews.length, 1);
      }),
    ));

  it("rejects tampered review backups with duplicate expected pages, mismatched page maps, or foreign prompt ownership", () =>
    run(
      Effect.gen(function* () {
        const source = yield* started();
        const tablet = reviewRoutes(overHttp(source.url, source.deviceToken));

        const docA = yield* called(
          source,
          "manual_publish",
          {
            projectKey: "locus",
            title: "Plan A",
            sections: [
              { id: "s0", title: "Zero", body: "Page zero." },
              { id: "s1", title: "One", body: "Page one." },
            ],
          },
          Published,
        );

        const fileA = yield* Effect.flatMap(tablet.file(docA.documentId, "latest"), (answer) =>
          parsed(answer, FileAnswer),
        ).pipe(Effect.map(({ reviewFile }) => reviewFile));

        const docB = yield* called(
          source,
          "manual_publish",
          {
            sessionId: fileA.sessionId,
            title: "Plan B",
            sections: [{ id: "b0", title: "B Zero", body: "Body B." }],
          },
          Published,
        );

        const { review } = yield* Effect.flatMap(
          tablet.begin(announcement(fileA, "tamper-rvw", [0, 1])),
          (answer) => parsed(answer, ReviewAnswer),
        );

        yield* Effect.forEach(
          [0, 1],
          (page) =>
            tablet.upload(review.id, page, {
              clientId: `tamper-rvw-p${page}`,
              image: marked(page),
            }),
          ONE,
        );

        yield* Effect.flatMap(tablet.submit(review.id), (answer) => parsed(answer, SubmitAnswer));

        const zip = yield* backupOf(source);
        const entries = readZipIndependent(zip);
        const reviewRows = yield* ndjsonRows(entries, "data/reviews.ndjson");
        const promptRows = yield* ndjsonRows(entries, "data/prompts.ndjson");
        const [reviewRow] = reviewRows;

        assert.ok(reviewRow !== undefined);
        assert.equal(promptRows.length, 2);

        // Case 1: duplicate expected pages [0, 0] with mapped pages [0, 1] and only page-0 prompt.
        const dupExpectedZip = yield* rewriteBackup(
          zip,
          {
            "data/reviews.ndjson": toNdjson([
              {
                ...reviewRow,
                expected_json: canonicalJson([
                  { page: 0, clientId: "tamper-rvw-p0" },
                  { page: 0, clientId: "tamper-rvw-p1" },
                ]),
              },
            ]),
            "data/prompts.ndjson": toNdjson(
              Arr.filter(promptRows, (row) => row["review_page"] === 0),
            ),
          },
          { prompts: 1 },
        );

        const target1 = yield* started();
        const status1 = yield* restore(target1, dupExpectedZip);

        assert.equal(status1, 422);

        // Case 2: prompt belonging to document B inside a review of document A (same session).
        const wrongDocPromptZip = yield* rewriteBackup(zip, {
          "data/prompts.ndjson": toNdjson(
            Arr.map(promptRows, (row, index) =>
              index === 0 ? { ...row, document_id: docB.documentId } : row,
            ),
          ),
        });

        const target2 = yield* started();
        const status2 = yield* restore(target2, wrongDocPromptZip);

        assert.equal(status2, 422);

        // Case 3: mapped pages [0, 0] do not match expected pages [0, 1].
        const firstMapped = fileA.pages[0];

        assert.ok(firstMapped !== undefined);

        const dupMappedZip = yield* rewriteBackup(zip, {
          "data/reviews.ndjson": toNdjson([
            {
              ...reviewRow,
              pages_map_json: canonicalJson([firstMapped, firstMapped]),
            },
          ]),
        });

        const target3 = yield* started();
        const status3 = yield* restore(target3, dupMappedZip);

        assert.equal(status3, 422);

        // Case 4 (R2-12): swapped review_page values between the two prompts.
        const swappedPagesZip = yield* rewriteBackup(zip, {
          "data/prompts.ndjson": toNdjson(
            Arr.map(promptRows, (row) => ({
              ...row,
              review_page: row["review_page"] === 0 ? 1 : 0,
            })),
          ),
        });

        const target4 = yield* started();
        const status4 = yield* restore(target4, swappedPagesZip);

        assert.equal(status4, 422);

        // Case 5 (R2-12): wrong section_id on a review prompt.
        const pageZeroPrompt = Arr.findFirst(promptRows, (row) => row["review_page"] === 0);

        assert.ok(Option.isSome(pageZeroPrompt));
        assert.notEqual(pageZeroPrompt.value["section_id"], "s1");

        const wrongSectionZip = yield* rewriteBackup(zip, {
          "data/prompts.ndjson": toNdjson(
            Arr.map(promptRows, (row) =>
              row["review_page"] === 0 ? { ...row, section_id: "s1" } : row,
            ),
          ),
        });

        const target5 = yield* started();
        const status5 = yield* restore(target5, wrongSectionZip);

        assert.equal(status5, 422);

        // Case 6 (R2-12): wrong client_id on a review prompt.
        const wrongClientZip = yield* rewriteBackup(zip, {
          "data/prompts.ndjson": toNdjson(
            Arr.map(promptRows, (row, index) =>
              index === 0 ? { ...row, client_id: "wrong-client-id" } : row,
            ),
          ),
        });

        const target6 = yield* started();
        const status6 = yield* restore(target6, wrongClientZip);

        assert.equal(status6, 422);

        // Case 7 (R2-12): wrong device_id on a review prompt.
        const wrongDeviceZip = yield* rewriteBackup(zip, {
          "data/prompts.ndjson": toNdjson(
            Arr.map(promptRows, (row, index) =>
              index === 0 ? { ...row, device_id: "dev_other_tablet" } : row,
            ),
          ),
        });

        const target7 = yield* started();
        const status7 = yield* restore(target7, wrongDeviceZip);

        assert.equal(status7, 422);

        // Case 8 (R2-12): wrong revision on a review prompt.
        const wrongRevisionZip = yield* rewriteBackup(zip, {
          "data/prompts.ndjson": toNdjson(
            Arr.map(promptRows, (row, index) => (index === 0 ? { ...row, revision: 99 } : row)),
          ),
        });

        const target8 = yield* started();
        const status8 = yield* restore(target8, wrongRevisionZip);

        assert.equal(status8, 422);
      }),
    ));
});
