// Whole-plan reviews in the workspace backup (backup.ts): the submitted ones, and which of their pages
// each annotation is. A review still being uploaded is left out, and so is the record of review PDFs,
// which is made again on demand. Backups made before reviews existed have neither file nor fields.

import { Effect, Schema } from "effect";
import * as Arr from "effect/Array";

import type { Db } from "../core/db.ts";
import { AppError } from "../core/errors.ts";
import { ReviewPageSchema } from "../protocol/device.ts";

export const REVIEWS_PATH = "data/reviews.ndjson";

const Id = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u));

const PageIndex = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const Positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** What a prompt's record says of its review. */
export const ReviewOfPrompt = Schema.Struct({
  review_id: Id.pipe(Schema.NullOr, Schema.optionalKey),
  review_page: PageIndex.pipe(Schema.NullOr, Schema.optionalKey),
});

export const ReviewRecord = Schema.Struct({
  id: Id,
  device_id: Schema.String,
  client_id: Schema.String,
  request_hash: Schema.String,
  state: Schema.Literal("submitted"),
  document_id: Id,
  session_id: Id,
  revision: Positive,
  file_sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  page_count: Positive,
  pages_map_json: Schema.String,
  expected_json: Schema.String,
  unreadable_json: Schema.String,
  device_created_at: Schema.NullOr(Schema.String),
  created_at: Schema.Finite,
  updated_at: Schema.Finite,
  submitted_at: Schema.Finite,
});

export type ReviewRecord = typeof ReviewRecord.Type;

interface ReviewedPrompt extends Schema.Schema.Type<typeof ReviewOfPrompt> {
  readonly id: string;
  readonly session_id: string;
}

/** One batch of the records to back up, always in the same order. */
export const reviewRecords = (db: Db, offset: number, limit: number): ReadonlyArray<ReviewRecord> =>
  db.all<ReviewRecord>(
    `SELECT id, device_id, client_id, request_hash, state, document_id, session_id, revision,
            file_sha256, page_count, pages_map_json, expected_json, unreadable_json,
            device_created_at, created_at, updated_at, submitted_at
       FROM reviews WHERE state = 'submitted' ORDER BY created_at, id LIMIT ? OFFSET ?`,
    limit,
    offset,
  );

export const insertReview = (db: Db, row: ReviewRecord) =>
  db.run(
    `INSERT INTO reviews
       (id, device_id, client_id, request_hash, state, document_id, session_id, revision,
        file_sha256, page_count, pages_map_json, expected_json, unreadable_json,
        device_created_at, created_at, updated_at, submitted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.device_id,
    row.client_id,
    row.request_hash,
    row.state,
    row.document_id,
    row.session_id,
    row.revision,
    row.file_sha256,
    row.page_count,
    row.pages_map_json,
    row.expected_json,
    row.unreadable_json,
    row.device_created_at,
    row.created_at,
    row.updated_at,
    row.submitted_at,
  );

const invalid = (message: string, cause?: unknown) =>
  new AppError({ status: 422, code: "invalid_backup", message, cause });

const ReviewJson = Schema.Struct({
  pages_map_json: ReviewPageSchema.pipe(Schema.Array, Schema.fromJsonString),
  expected_json: Schema.Struct({ page: PageIndex, clientId: Schema.String }).pipe(
    Schema.Array,
    Schema.fromJsonString,
  ),
  unreadable_json: Schema.Struct({ page: PageIndex, reason: Schema.String }).pipe(
    Schema.Array,
    Schema.fromJsonString,
  ),
});

/** The pages a review must have an annotation for, once its JSON columns are known to be sound. */
const pagesOf = (row: ReviewRecord) =>
  Effect.gen(function* () {
    const json = yield* Schema.decodeEffect(ReviewJson)(row).pipe(
      Effect.mapError((cause) => invalid(`Review ${row.id}: ${cause.message}`, cause)),
    );

    const expected = Arr.map(json.expected_json, ({ page }) => page);
    const mapped = Arr.map(json.pages_map_json, ({ page }) => page);

    if (expected.length === 0) return yield* invalid(`Review ${row.id} has no pages`);

    if (expected.length !== mapped.length || Arr.difference(expected, mapped).length > 0) {
      return yield* invalid(`Review ${row.id} maps other pages than it expects`);
    }

    return expected;
  });

/**
 * Refuses a backup whose reviews are not whole: each is of a revision in the backup, and has exactly
 * one annotation for each of its pages, in its own session.
 */
export const checkReviews = (
  reviews: ReadonlyArray<ReviewRecord>,
  prompts: ReadonlyArray<ReviewedPrompt>,
  revisionKeys: ReadonlySet<string>,
) =>
  Effect.gen(function* () {
    /** The pages no annotation was seen for yet, by review. */
    const waiting = new Map<string, { readonly session: string; readonly pages: Set<number> }>();

    for (const row of reviews) {
      if (waiting.has(row.id)) return yield* invalid(`Duplicate review id ${row.id}`);

      if (!revisionKeys.has(`${row.document_id}#${row.revision}`)) {
        return yield* invalid(`Review ${row.id} is of a revision that is not in the backup`);
      }

      const expected = yield* pagesOf(row);

      waiting.set(row.id, { session: row.session_id, pages: new Set(expected) });
    }

    for (const row of prompts) {
      const reviewId = row.review_id ?? null;
      const page = row.review_page ?? null;

      if (reviewId === null && page === null) continue;

      const review = waiting.get(reviewId ?? "");

      if (review?.session !== row.session_id || !review.pages.delete(page ?? -1)) {
        return yield* invalid(`Prompt ${row.id} is not a page its review still needs`);
      }
    }

    for (const [id, { pages }] of waiting) {
      if (pages.size > 0) return yield* invalid(`Review ${id} has fewer annotations than pages`);
    }
  });
