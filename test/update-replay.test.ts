import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Schema, type Scope } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Str from "effect/String";
import { first, type SqlNull } from "../src/core/sql.ts";
import {
  announcement,
  FileAnswer,
  overHttp,
  parsed,
  ReviewAnswer,
  reviewRoutes,
  SubmitAnswer,
} from "./fixtures/reviews.ts";
import { Canvas } from "./fixtures/synth.ts";
import { readZipIndependent } from "./fixtures/zipRead.ts";
import { startHarness, tool, type Harness } from "./helpers.ts";

/**
 * S2 (R2-07): manual_update replay is determined strictly by the canonical hash of the original
 * request (before id generation and before merging), persisted on revisions.request_hash and
 * preserved across backup/restore and v7 -> v8 upgrades.
 */

const FIXTURES = `${import.meta.dirname}/fixtures`;

const Published = Schema.Struct({ documentId: Schema.String, revision: Schema.Int });

const Updated = Schema.Struct({
  status: Schema.Literal("updated"),
  documentId: Schema.String,
  revision: Schema.Int,
  merged: Schema.Boolean,
  sections: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
});

const ConflictResult = Schema.Struct({
  status: Schema.Literal("conflict"),
  documentId: Schema.String,
  baseRevision: Schema.Int,
  currentRevision: Schema.Int,
  conflicts: Schema.Array(Schema.Struct({ sectionId: Schema.String, reason: Schema.String })),
});

const ToolError = Schema.Struct({ error: Schema.String });

const BackupFile = Schema.Struct({ file: Schema.Struct({ url: Schema.String }) });

const RestoreUpload = Schema.Struct({ upload: Schema.Struct({ url: Schema.String }) });

const marked = (page: number) => {
  const canvas = new Canvas(351, 468);

  canvas.line(20, 20 + page * 10, 300, 60 + page * 10, 2);

  return canvas.png();
};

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

const versionSevenDatabase = (dataDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const sql = yield* fs.readFileString(`${FIXTURES}/workspace-v7.sql`);

    yield* fs.makeDirectory(dataDir, { recursive: true });

    const db = new DatabaseSync(`${dataDir}/manual.sqlite`);

    db.exec(sql);
    db.close();
  }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);

const run = <A, E>(
  program: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient | FileSystem.FileSystem>,
) =>
  program.pipe(
    Effect.scoped,
    Effect.provide([FetchHttpClient.layer, NodeServices.layer]),
    Effect.runPromise,
  );

describe("S2: manual_update canonical request_hash replay", () => {
  it("handles repeats with/without ids, merged repeats, same-merged-result non-replays, note/resolves changes and repeats after later revisions", () =>
    run(
      Effect.gen(function* () {
        const h = yield* started();
        const tablet = reviewRoutes(overHttp(h.url, h.deviceToken));

        const doc = yield* called(
          h,
          "manual_publish",
          {
            projectKey: "locus",
            title: "Replay Spec",
            sections: [
              { id: "sec-a", title: "Alpha", body: "Alpha v1." },
              { id: "sec-b", title: "Beta", body: "Beta v1." },
            ],
          },
          Published,
        );

        // 1. Identical repeat WITHOUT section id (unmerged -> rev 2).
        const noIdArgs = {
          documentId: doc.documentId,
          baseRevision: 1,
          sections: [
            { id: "sec-a", title: "Alpha", body: "Alpha v1." },
            { id: "sec-b", title: "Beta", body: "Beta v1." },
            { title: "Gamma", body: "Added without id." },
          ],
          note: "Add Gamma",
        };

        const rev2 = yield* called(h, "manual_update", noIdArgs, Updated);
        const rev2Replay = yield* called(h, "manual_update", noIdArgs, Updated);

        assert.deepEqual([rev2.revision, rev2.merged], [2, false]);
        assert.deepEqual(rev2Replay, rev2);
        const gammaId = rev2.sections[2]?.id ?? "";

        assert.ok(Str.startsWith("sec_")(gammaId));

        // 2. Identical repeat WITH explicit ids (rev 3, edits sec-b).
        const withIdArgs = {
          documentId: doc.documentId,
          baseRevision: 2,
          sections: [
            { id: "sec-a", title: "Alpha", body: "Alpha v1." },
            { id: "sec-b", title: "Beta", body: "Beta v3." },
            { id: gammaId, title: "Gamma", body: "Added without id." },
          ],
          note: "Edit Beta",
        };

        const rev3 = yield* called(h, "manual_update", withIdArgs, Updated);
        const rev3Replay = yield* called(h, "manual_update", withIdArgs, Updated);

        assert.deepEqual([rev3.revision, rev3.merged], [3, false]);
        assert.deepEqual(rev3Replay, rev3);

        // Create and read a review on revision 2 before doing a merged update from baseRevision 2.
        const file2 = yield* Effect.flatMap(tablet.file(doc.documentId, 2), (answer) =>
          parsed(answer, FileAnswer),
        ).pipe(Effect.map(({ reviewFile }) => reviewFile));

        const { review } = yield* Effect.flatMap(
          tablet.begin(announcement(file2, "r2-07-merge-rvw", [0])),
          (answer) => parsed(answer, ReviewAnswer),
        );

        yield* tablet.upload(review.id, 0, {
          clientId: "r2-07-merge-rvw-p0",
          image: marked(0),
        });

        const submitted = yield* Effect.flatMap(tablet.submit(review.id), (answer) =>
          parsed(answer, SubmitAnswer),
        );

        yield* Effect.promise(() => tool(h, "manual_annotations", { reviewId: review.id }));

        // 3. Identical repeat AFTER A MERGE adding a new section WITHOUT an id while resolving review (rev 4).
        const mergedNoIdArgs = {
          documentId: doc.documentId,
          baseRevision: 2,
          sections: [
            { id: "sec-a", title: "Alpha", body: "Alpha v4." },
            { id: "sec-b", title: "Beta", body: "Beta v1." },
            { id: gammaId, title: "Gamma", body: "Added without id." },
            { title: "Delta", body: "Added in merged update without id." },
          ],
          resolves: [review.id],
          note: "Merge Alpha and Delta",
        };

        const rev4 = yield* called(h, "manual_update", mergedNoIdArgs, Updated);
        const rev4Replay = yield* called(h, "manual_update", mergedNoIdArgs, Updated);

        assert.deepEqual([rev4.revision, rev4.merged], [4, true]);
        assert.deepEqual(rev4Replay, rev4);

        const deltaId = rev4.sections[3]?.id ?? "";

        assert.ok(Str.startsWith("sec_")(deltaId));

        // 4. Same content with ANOTHER note or OTHER resolves must NOT match as a replay.
        const differentNote = yield* called(
          h,
          "manual_update",
          { ...mergedNoIdArgs, note: "Another note" },
          ToolError,
        );

        assert.equal(differentNote.error, "review_already_resolved");

        const firstPromptId = submitted.review.prompts[0]?.id ?? "";

        const differentResolves = yield* called(
          h,
          "manual_update",
          { ...mergedNoIdArgs, resolves: [firstPromptId] },
          ToolError,
        );

        assert.equal(differentResolves.error, "review_already_resolved");

        // 5. Advance to rev 5 changing sec-a, then send a DIFFERENT request from baseRevision 2
        // that would have produced the exact same merged source as rev 4 (explicitly setting both
        // Alpha v4, Beta v3, and Delta with its explicit id). Because its request_hash differs
        // from rev 4, it must NOT falsely replay rev 4; it must conflict with rev 5 on sec-a!
        const rev5 = yield* called(
          h,
          "manual_update",
          {
            documentId: doc.documentId,
            baseRevision: 4,
            sections: [
              { id: "sec-a", title: "Alpha", body: "Alpha v5." },
              { id: "sec-b", title: "Beta", body: "Beta v3." },
              { id: gammaId, title: "Gamma", body: "Added without id." },
              { id: deltaId, title: "Delta", body: "Added in merged update without id." },
            ],
            note: "Rev 5 edits Alpha",
          },
          Updated,
        );

        assert.equal(rev5.revision, 5);

        const differentSameMergedResult = yield* called(
          h,
          "manual_update",
          {
            documentId: doc.documentId,
            baseRevision: 2,
            sections: [
              { id: "sec-a", title: "Alpha", body: "Alpha v4." },
              { id: "sec-b", title: "Beta", body: "Beta v3." },
              { id: gammaId, title: "Gamma", body: "Added without id." },
              { id: deltaId, title: "Delta", body: "Added in merged update without id." },
            ],
            note: "Merge Alpha and Delta",
          },
          ConflictResult,
        );

        assert.equal(differentSameMergedResult.status, "conflict");
        assert.equal(differentSameMergedResult.currentRevision, 5);
        assert.equal(differentSameMergedResult.conflicts[0]?.sectionId, "sec-a");

        // 6. Repeat of an earlier request (rev 2 and rev 4) AFTER later revisions (rev 5) still replays cleanly.
        const rev2AfterRev5 = yield* called(h, "manual_update", noIdArgs, Updated);
        const rev4AfterRev5 = yield* called(h, "manual_update", mergedNoIdArgs, Updated);

        assert.deepEqual(rev2AfterRev5, rev2);
        assert.deepEqual(rev4AfterRev5, rev4);

        // 7. Same content as rev 3 with a different note and no resolves creates a new revision (not a replay).
        const rev6 = yield* called(
          h,
          "manual_update",
          {
            documentId: doc.documentId,
            baseRevision: 5,
            sections: [
              { id: "sec-a", title: "Alpha", body: "Alpha v5." },
              { id: "sec-b", title: "Beta", body: "Beta v3." },
              { id: gammaId, title: "Gamma", body: "Added without id." },
              { id: deltaId, title: "Delta", body: "Added in merged update without id." },
            ],
            note: "Note A",
          },
          Updated,
        );

        const rev7 = yield* called(
          h,
          "manual_update",
          {
            documentId: doc.documentId,
            baseRevision: 5,
            sections: [
              { id: "sec-a", title: "Alpha", body: "Alpha v5." },
              { id: "sec-b", title: "Beta", body: "Beta v3." },
              { id: gammaId, title: "Gamma", body: "Added without id." },
              { id: deltaId, title: "Delta", body: "Added in merged update without id." },
            ],
            note: "Note B",
          },
          Updated,
        );

        assert.deepEqual([rev6.revision, rev7.revision], [6, 7]);
      }),
    ));

  it("carries request_hash across backup/restore, restores older backups without it, and upgrades v7 databases", () =>
    run(
      Effect.gen(function* () {
        // 1. Backup and restore preserves request_hash so replays remain idempotent after restore.
        const source = yield* started();

        const doc = yield* called(
          source,
          "manual_publish",
          {
            projectKey: "locus",
            title: "Backup Replay Plan",
            sections: [{ id: "s1", title: "One", body: "Original." }],
          },
          Published,
        );

        const updateArgs = {
          documentId: doc.documentId,
          baseRevision: 1,
          sections: [
            { id: "s1", title: "One", body: "Original." },
            { title: "Two", body: "Added without id." },
          ],
          note: "Add Two",
        };

        const rev2 = yield* called(source, "manual_update", updateArgs, Updated);

        assert.equal(rev2.revision, 2);

        const { file } = yield* called(source, "manual_backup", {}, BackupFile);
        const backupResp = yield* HttpClient.execute(HttpClientRequest.get(file.url));
        const backupBuf = yield* backupResp.arrayBuffer;
        const backupBytes = new Uint8Array(backupBuf);
        const entries = readZipIndependent(backupBytes);
        const revNdjson = new TextDecoder().decode(entries.get("data/revisions.ndjson")?.bytes);

        assert.ok(Str.includes('"request_hash"')(revNdjson), "backup must carry request_hash");

        const target = yield* started();
        const { upload } = yield* called(target, "manual_restore", {}, RestoreUpload);

        const restoreResp = yield* HttpClient.execute(
          HttpClientRequest.bodyUint8Array(
            HttpClientRequest.put(upload.url),
            backupBytes,
            "application/zip",
          ),
        );

        assert.equal(restoreResp.status, 200);

        const replayedAfterRestore = yield* called(target, "manual_update", updateArgs, Updated);

        assert.deepEqual(replayedAfterRestore, rev2);

        // 2. Restore a v7 backup made before request_hash existed.
        const fs = yield* FileSystem.FileSystem;
        const v7Zip = yield* fs.readFile(`${FIXTURES}/workspace-v7.zip`);
        const v7Target = yield* started();
        const v7Upload = yield* called(v7Target, "manual_restore", {}, RestoreUpload);

        const v7Restore = yield* HttpClient.execute(
          HttpClientRequest.bodyUint8Array(
            HttpClientRequest.put(v7Upload.upload.url),
            v7Zip,
            "application/zip",
          ),
        );

        assert.equal(v7Restore.status, 200);

        // 3. Upgrade a v7 SQLite database through migration 8 and verify request_hash column works.
        const upgraded = yield* started({ seed: versionSevenDatabase });

        const oldRow = first(
          upgraded.app.db.sql.exec<{ readonly request_hash: string | SqlNull }>(
            "SELECT request_hash FROM revisions WHERE document_id = ? AND revision = 1",
            "doc_3qCBrrRFan3G",
          ),
        );

        assert.equal(oldRow?.request_hash, null);

        const upgradedUpdate = {
          documentId: "doc_3qCBrrRFan3G",
          baseRevision: 1,
          sections: [{ title: "Upgraded", body: "Updated after v8 upgrade." }],
          note: "Post-upgrade",
        };

        const upRev2 = yield* called(upgraded, "manual_update", upgradedUpdate, Updated);
        const upRev2Replay = yield* called(upgraded, "manual_update", upgradedUpdate, Updated);

        assert.equal(upRev2.revision, 2);
        assert.deepEqual(upRev2Replay, upRev2);

        const hashes = upgraded.app.db.sql
          .exec<{ readonly request_hash: string | SqlNull }>(
            "SELECT request_hash FROM revisions WHERE document_id = ? ORDER BY revision",
            "doc_3qCBrrRFan3G",
          )
          .toArray();

        assert.equal(hashes[0]?.request_hash, null);
        assert.equal(hashes[1]?.request_hash?.length, 64);
      }),
    ));
});
