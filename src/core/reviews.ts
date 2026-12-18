// Whole-plan PDF reviews in the database. The device announces a review, uploads its pages one by one
// and submits it. Until then nothing but these tables knows of it; the submit turns every page into an
// ordinary annotation in one transaction, with one event for all of them.

import { DateTime, Option, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import * as Str from "effect/String";

import {
  ReviewPageSchema,
  type ReviewCreateRequest,
  type ReviewPage,
  type ReviewPageMeta,
} from "../protocol/device.ts";
import type { StagedBlob } from "./blobs.ts";
import type { Db, SqlNull } from "./db.ts";
import type { DocSource } from "./document.ts";
import { AppError, conflict, notFound, unprocessable } from "./errors.ts";
import { recordEvent } from "./eventLog.ts";
import { canonicalJson, newId, sha256 } from "./ids.ts";
import type { PromptRow, PromptSummaryRow } from "./store.ts";

/** An uploading review nobody touched for this long is over, and its pages are deleted. */
const REVIEW_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;

/** The most recent reviews the device gets in one list. */
const LISTED_REVIEWS = 20;

/** Max staged page rows deleted per batch during expiry, keeping memory bounded. */
const EXPIRY_PAGE_BATCH = 32;

interface ReviewFileRow {
  readonly sha256: string;
  readonly document_id: string;
  readonly revision: number;
  readonly byte_length: number;
  readonly page_count: number;
  readonly page_width: number;
  readonly page_height: number;
  readonly pages_json: string;
}

interface ReviewRow {
  readonly id: string;
  readonly device_id: string;
  readonly client_id: string;
  readonly request_hash: string;
  readonly state: "uploading" | "submitted" | "expired";
  readonly document_id: string;
  readonly session_id: string;
  readonly revision: number;
  readonly file_sha256: string;
  readonly page_count: number;
  /** The page map of the expected pages, as the server made it. */
  readonly pages_map_json: string;
  readonly expected_json: string;
  readonly unreadable_json: string;
  readonly device_created_at: string | SqlNull;
  readonly created_at: number;
  readonly submitted_at: number | SqlNull;
}

interface ReviewPageMetaRow {
  readonly client_id: string;
  readonly width: number;
  readonly height: number;
}

/** A review PDF the server made: what `review_files` records of it. */
export interface BuiltReviewFile {
  readonly sha256: string;
  readonly byteLength: number;
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly pages: ReadonlyArray<ReviewPage>;
}

/** What identifies a page upload: the same values are the same upload, sent again. */
interface ReviewPageUpload {
  readonly deviceId: string;
  readonly reviewId: string;
  readonly page: number;
  readonly meta: ReviewPageMeta;
  readonly ink: Option.Option<string>;
  readonly image: Pick<StagedBlob, "sha256">;
}

/** What reviews need of the rest of the store. */
interface ReviewStorePorts<PromptView> {
  readonly requireRevision: (
    documentId: string,
    revision: number,
  ) => {
    readonly doc: {
      readonly id: string;
      readonly session_id: string;
      readonly latest_revision: number;
    };
    readonly row: { readonly revision: number; readonly created_at: number };
    readonly source: DocSource;
  };
  readonly putBlob: (blob: StagedBlob) => string;
  readonly promptView: (row: PromptSummaryRow) => PromptView;
  readonly unreadCount: (sessionId: string) => number;
}

const pageMapOf = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(ReviewPageSchema)));

const ExpectedPage = Schema.Struct({ page: Schema.Int, clientId: Schema.String });

type ExpectedPage = typeof ExpectedPage.Type;

const expectedPagesOf = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ExpectedPage)),
);

const unreadablePagesOf = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ page: Schema.Int, reason: Schema.String }))),
);

/** The value of a JSON column this module wrote itself. */
const stored = <A>(value: Option.Option<A>): A =>
  Option.getOrThrowWith(
    value,
    () => new AppError({ status: 500, code: "internal", message: "A stored review is damaged" }),
  );

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const isoOrNull = (ms: number | SqlNull): string | SqlNull => (ms === null ? null : iso(ms));

const isReviewId = Str.startsWith("rvw_");

const isUnread = (row: Pick<PromptRow, "status">) =>
  row.status === "received" || row.status === "delivered";

const isResolved = (row: Pick<PromptRow, "status" | "resolved_revision">) =>
  row.status === "resolved" || row.resolved_revision !== null;

const byPage = Order.mapInput(Order.Number, (entry: { readonly page: number }) => entry.page);

const hasRepeats = (values: ReadonlyArray<string | number>) => new Set(values).size < values.length;

/** The request with its pages in page order, so that their order in the body means nothing. */
const normalized = (body: ReviewCreateRequest) => {
  const pages = Arr.sort(body.pages, byPage);
  const unreadable = Arr.sort(body.unreadable ?? [], byPage);
  const named = Arr.map([...pages, ...unreadable], (entry) => entry.page);

  if (hasRepeats(named)) return unprocessable("invalid_review", "A page is named twice");

  if (hasRepeats(Arr.map(pages, (entry) => entry.clientId))) {
    return unprocessable("invalid_review", "Two pages have the same clientId");
  }

  const { createdAt, documentId, fileSha256, revision } = body;

  const hash = sha256(
    canonicalJson({
      createdAt: createdAt ?? null,
      documentId,
      revision,
      fileSha256,
      pages,
      unreadable,
    }),
  );

  return { pages, unreadable, lastPage: Math.max(...named), hash };
};

const uploadHash = ({ image, ink, meta }: ReviewPageUpload) =>
  sha256(Arr.join([canonicalJson(meta), Option.getOrElse(ink, () => ""), image.sha256], "\n"));

const incomplete = (message: string, missing: ReadonlyArray<number>) =>
  new AppError({ status: 409, code: "review_incomplete", message, details: { missing } });

export const reviewTables = <PromptView>(
  db: Db,
  now: () => number,
  ports: ReviewStorePorts<PromptView>,
) => {
  // ---------------------------------------------------------------- the PDF files

  const fileView = (file: ReviewFileRow) => {
    const { doc, row, source } = ports.requireRevision(file.document_id, file.revision);

    return {
      documentId: doc.id,
      sessionId: doc.session_id,
      title: source.title,
      revision: row.revision,
      latestRevision: doc.latest_revision,
      createdAt: iso(row.created_at),
      sha256: file.sha256,
      byteLength: file.byte_length,
      pageCount: file.page_count,
      pageWidth: file.page_width,
      pageHeight: file.page_height,
      pages: stored(pageMapOf(file.pages_json)),
      pdf: `/v1/device/documents/${doc.id}/revisions/${row.revision}/review.pdf`,
    };
  };

  const fileByHash = (hash: string) =>
    fileView(
      db.get<ReviewFileRow>("SELECT * FROM review_files WHERE sha256 = ?", hash) ??
        notFound("Review file"),
    );

  /** The file recorded last for the revision, if it was ever made. */
  const latestFile = (documentId: string, revision: number) =>
    Option.map(
      Option.fromUndefinedOr(
        db.get<ReviewFileRow>(
          "SELECT * FROM review_files WHERE document_id = ? AND revision = ? ORDER BY created_at DESC, rowid DESC LIMIT 1",
          documentId,
          revision,
        ),
      ),
      fileView,
    );

  /** Records a file next to the revision's older ones, which tablets may still hold. */
  const recordFile = (documentId: string, revision: number, built: BuiltReviewFile) => {
    db.run(
      `INSERT INTO review_files
         (sha256, document_id, revision, byte_length, page_count, page_width, page_height, pages_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (sha256) DO UPDATE SET created_at = excluded.created_at`,
      built.sha256,
      documentId,
      revision,
      built.byteLength,
      built.pages.length,
      built.pageWidth,
      built.pageHeight,
      canonicalJson(built.pages),
      now(),
    );

    return fileByHash(built.sha256);
  };

  // ---------------------------------------------------------------- reading reviews

  const reviewRow = (id: string) => db.get<ReviewRow>("SELECT * FROM reviews WHERE id = ?", id);

  /** Another device's review does not exist for this one. */
  const ownReview = (deviceId: string, id: string): ReviewRow =>
    db.get<ReviewRow>("SELECT * FROM reviews WHERE id = ? AND device_id = ?", id, deviceId) ??
    notFound("Review");

  const promptsOf = (reviewId: string) =>
    db.all<PromptSummaryRow>(
      `SELECT id, client_id, kind, status, session_id, document_id, revision, section_id,
              resolved_revision, created_at
         FROM prompts WHERE review_id = ? ORDER BY review_page`,
      reviewId,
    );

  const uploadedPageNumbers = (reviewId: string) =>
    Arr.map(
      db.all<{ readonly page: number }>(
        "SELECT page FROM review_pages WHERE review_id = ? ORDER BY page",
        reviewId,
      ),
      ({ page }) => page,
    );

  const view = (review: ReviewRow) => {
    const submitted = review.state === "submitted";
    const prompts = submitted ? promptsOf(review.id) : [];
    const expected = Arr.map(stored(expectedPagesOf(review.expected_json)), ({ page }) => page);

    const received = submitted ? expected : uploadedPageNumbers(review.id);

    const revisions = Arr.filterMap(prompts, (prompt) =>
      Result.fromNullishOr(prompt.resolved_revision, () => undefined),
    );

    const resolved = revisions.length > 0 && revisions.length === prompts.length;

    return {
      id: review.id,
      clientId: review.client_id,
      state: review.state,
      documentId: review.document_id,
      sessionId: review.session_id,
      revision: review.revision,
      fileSha256: review.file_sha256,
      pageCount: review.page_count,
      expected,
      received,
      missing: Arr.difference(expected, received),
      unreadable: stored(unreadablePagesOf(review.unreadable_json)),
      prompts: Arr.map(prompts, ports.promptView),
      resolvedRevision: resolved ? Math.max(...revisions) : null,
      createdAt: iso(review.created_at),
      submittedAt: isoOrNull(review.submitted_at),
    };
  };

  const get = (deviceId: string, id: string) => view(ownReview(deviceId, id));

  /** The device's reviews, of one document or of all, newest first. */
  const list = (deviceId: string, documentId: Option.Option<string>) =>
    Arr.map(
      db.all<ReviewRow>(
        `SELECT * FROM reviews WHERE device_id = ? AND document_id = coalesce(?, document_id)
          ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        deviceId,
        Option.getOrNull(documentId),
        LISTED_REVIEWS,
      ),
      view,
    );

  // ---------------------------------------------------------------- expiry

  /**
   * Ends the uploading reviews whose time is up and returns how many images that deleted. Only their
   * rows: bytes kept elsewhere are orphans from then on (see `Blobs.scheduleSweep`).
   */
  const expireStale = (): number =>
    db.tx(() => {
      const t = now();
      const cutoff = t - REVIEW_EXPIRY_MS;
      let deleted = 0;

      for (;;) {
        const stale = db.get<{ readonly id: string }>(
          "SELECT id FROM reviews WHERE state = 'uploading' AND updated_at <= ? LIMIT 1",
          cutoff,
        );

        if (stale === undefined) return deleted;

        for (;;) {
          const batch = db.all<{ readonly page: number; readonly image_blob_id: string }>(
            "SELECT page, image_blob_id FROM review_pages WHERE review_id = ? ORDER BY page LIMIT ?",
            stale.id,
            EXPIRY_PAGE_BATCH,
          );

          if (batch.length === 0) break;

          for (const { image_blob_id, page } of batch) {
            db.run("DELETE FROM review_pages WHERE review_id = ? AND page = ?", stale.id, page);
            db.run("DELETE FROM blobs WHERE id = ?", image_blob_id);
            deleted += 1;
          }
        }

        db.run("UPDATE reviews SET state = 'expired', updated_at = ? WHERE id = ?", t, stale.id);
      }
    });

  /** When the next uploading review that holds images expires, if nobody touches it. */
  const nextExpiry = () =>
    Option.map(
      Option.fromNullishOr(
        db.get<{ readonly at: number | SqlNull }>(
          `SELECT min(updated_at) AS at FROM reviews
            WHERE state = 'uploading' AND id IN (SELECT review_id FROM review_pages)`,
        )?.at,
      ),
      (touched) => touched + REVIEW_EXPIRY_MS,
    );

  // ---------------------------------------------------------------- sending one

  /** A page becomes a prompt with its own clientId, which no other prompt of the device may have. */
  const requireUnusedClientId = (deviceId: string, { clientId, page }: ExpectedPage) => {
    const taken = db.get(
      "SELECT 1 FROM prompts WHERE device_id = ? AND client_id = ?",
      deviceId,
      clientId,
    );

    if (taken === undefined) return;

    conflict(
      "idempotency_conflict",
      `The clientId of page ${page} was already used for another prompt`,
    );
  };

  const touch = (id: string) =>
    db.run("UPDATE reviews SET state = 'uploading', updated_at = ? WHERE id = ?", now(), id);

  /** Announces a review. The same request again is the same review, reopened if it had expired. */
  const begin = (deviceId: string, body: ReviewCreateRequest) =>
    db.tx(() => {
      const request = normalized(body);

      const existing = db.get<ReviewRow>(
        "SELECT * FROM reviews WHERE device_id = ? AND client_id = ?",
        deviceId,
        body.clientId,
      );

      if (existing !== undefined) {
        if (existing.request_hash !== request.hash) {
          return conflict("idempotency_conflict", "clientId was already used for another review");
        }

        if (existing.state !== "submitted") touch(existing.id);

        return { review: get(deviceId, existing.id), replayed: true };
      }

      const { doc } = ports.requireRevision(body.documentId, body.revision);

      const file =
        db.get<ReviewFileRow>(
          "SELECT * FROM review_files WHERE sha256 = ? AND document_id = ? AND revision = ?",
          body.fileSha256,
          doc.id,
          body.revision,
        ) ??
        conflict(
          "review_file_unknown",
          "fileSha256 is not a review PDF of this document and revision",
        );

      if (request.lastPage >= file.page_count) {
        return unprocessable("invalid_review", `The PDF has ${file.page_count} pages`);
      }

      for (const page of request.pages) requireUnusedClientId(deviceId, page);

      const expected = new Set(Arr.map(request.pages, ({ page }) => page));

      const pageMap = Arr.filter(stored(pageMapOf(file.pages_json)), ({ page }) =>
        expected.has(page),
      );

      const id = newId("rvw");
      const t = now();

      db.run(
        `INSERT INTO reviews
           (id, device_id, client_id, request_hash, state, document_id, session_id, revision, file_sha256,
            page_count, pages_map_json, expected_json, unreadable_json, device_created_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'uploading', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        deviceId,
        body.clientId,
        request.hash,
        doc.id,
        doc.session_id,
        body.revision,
        file.sha256,
        file.page_count,
        canonicalJson(pageMap),
        canonicalJson(request.pages),
        canonicalJson(request.unreadable),
        body.createdAt ?? null,
        t,
        t,
      );

      return { review: get(deviceId, id), replayed: false };
    });

  /**
   * The review, if this page is already in it; a conflict if it is there with other content. Lets a
   * caller answer a retry before it stores any bytes again.
   */
  const replayedPage = (upload: ReviewPageUpload) => {
    const { deviceId, meta, page, reviewId } = upload;
    const review = ownReview(deviceId, reviewId);

    const expected = Arr.findFirst(
      stored(expectedPagesOf(review.expected_json)),
      (entry) => entry.page === page,
    );

    if (review.state === "expired") {
      throw incomplete("The review expired: begin it again", view(review).missing);
    }

    if (Option.isNone(expected)) {
      return review.state === "submitted"
        ? conflict("review_submitted", `The review was submitted without page ${page}`)
        : unprocessable("invalid_review", `Page ${page} is not one of the review's pages`);
    }

    if (expected.value.clientId !== meta.clientId) {
      return unprocessable("invalid_review", `clientId is not the one announced for page ${page}`);
    }

    const existing = db.get<{ readonly request_hash: string }>(
      review.state === "submitted"
        ? "SELECT request_hash FROM prompts WHERE review_id = ? AND review_page = ?"
        : "SELECT request_hash FROM review_pages WHERE review_id = ? AND page = ?",
      reviewId,
      page,
    );

    if (existing === undefined) return Option.none();

    return existing.request_hash === uploadHash(upload)
      ? Option.some(view(review))
      : conflict("idempotency_conflict", `Page ${page} was already uploaded with other content`);
  };

  const addPage = (upload: Omit<ReviewPageUpload, "image"> & { readonly image: StagedBlob }) =>
    db.tx(() => {
      const replayed = replayedPage(upload);

      if (Option.isSome(replayed)) return { review: replayed.value, replayed: true };

      db.run(
        `INSERT INTO review_pages
           (review_id, page, client_id, request_hash, width, height, ink_json, image_blob_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        upload.reviewId,
        upload.page,
        upload.meta.clientId,
        uploadHash(upload),
        upload.meta.page.width,
        upload.meta.page.height,
        Option.getOrNull(upload.ink),
        ports.putBlob(upload.image),
        now(),
      );
      touch(upload.reviewId);

      return { review: get(upload.deviceId, upload.reviewId), replayed: false };
    });

  /** Makes one uploaded page an annotation, copying ink_json and image_blob_id inside SQL. */
  const promptFrom = (review: ReviewRow, page: number, sectionId: string, t: number) => {
    const uploaded = db.get<ReviewPageMetaRow>(
      "SELECT client_id, width, height FROM review_pages WHERE review_id = ? AND page = ?",
      review.id,
      page,
    );

    if (uploaded === undefined) {
      throw new AppError({
        status: 500,
        code: "internal",
        message: "A staged review page is missing",
      });
    }

    requireUnusedClientId(review.device_id, { page, clientId: uploaded.client_id });

    const id = newId("ann");

    db.run(
      `INSERT INTO prompts
         (id, device_id, client_id, request_hash, session_id, kind, document_id, revision, section_id,
          meta_json, ink_json, image_blob_id, status, device_created_at, created_at, review_id, review_page)
       SELECT ?, ?, client_id, request_hash, ?, 'page', ?, ?, ?, ?, ink_json, image_blob_id,
              'received', ?, ?, ?, ?
         FROM review_pages WHERE review_id = ? AND page = ?`,
      id,
      review.device_id,
      review.session_id,
      review.document_id,
      review.revision,
      sectionId,
      canonicalJson({
        page: {
          fileKind: "DOC",
          page,
          width: uploaded.width,
          height: uploaded.height,
        },
        rect: null,
        text: null,
      }),
      review.device_created_at,
      t,
      review.id,
      page,
      review.id,
      page,
    );

    return { id, sectionId };
  };

  /** Hands the whole review over, or nothing of it. Once it is submitted this changes nothing. */
  const submit = (deviceId: string, reviewId: string) =>
    db.tx(() => {
      const review = ownReview(deviceId, reviewId);

      if (review.state === "submitted") {
        return { review: view(review), replayed: true };
      }

      const { missing } = view(review);

      if (missing.length > 0) throw incomplete("Pages of the review are missing", missing);

      const t = now();
      const pageMap = stored(pageMapOf(review.pages_map_json));

      // Every expected page is staged; copy them one by one without pulling ink_json into JS.
      const prompts = Arr.map(pageMap, ({ page, sectionId }) =>
        promptFrom(review, page, sectionId, t),
      );

      db.run("DELETE FROM review_pages WHERE review_id = ?", reviewId);
      db.run(
        "UPDATE reviews SET state = 'submitted', submitted_at = ?, updated_at = ? WHERE id = ?",
        t,
        t,
        reviewId,
      );
      db.run("UPDATE sessions SET updated_at = ? WHERE id = ?", t, review.session_id);

      // One event for the review: it names the first page, and its reader gets all of them. No field
      // says so, because the published schema allows none that subscribers do not know yet.
      for (const first of Arr.take(prompts, 1)) {
        recordEvent(db, t, {
          name: "annotation.created",
          sessionId: Option.some(review.session_id),
          documentId: Option.some(review.document_id),
          data: {
            annotationId: first.id,
            sessionId: review.session_id,
            deviceId,
            kind: "page",
            documentId: review.document_id,
            revision: review.revision,
            sectionId: first.sectionId,
            pendingAnnotations: ports.unreadCount(review.session_id),
          },
        });
      }

      return { review: get(deviceId, reviewId), replayed: false };
    });

  // ---------------------------------------------------------------- agent side

  /** Which review an annotation is a page of, and what that page showed. */
  const pageOf = (prompt: Pick<PromptRow, "review_id" | "review_page">) =>
    Option.gen(function* () {
      const id = yield* Option.fromNullOr(prompt.review_id);
      const review = yield* Option.fromUndefinedOr(reviewRow(id));
      const pageMap = stored(pageMapOf(review.pages_map_json));
      const source = yield* Arr.findFirst(pageMap, ({ page }) => page === prompt.review_page);

      return {
        id,
        page: source.page,
        pageCount: review.page_count,
        pages: Arr.map(pageMap, ({ page }) => page),
        unreadable: stored(unreadablePagesOf(review.unreadable_json)),
        source,
      };
    });

  /** The reviews these annotations belong to, and how much of each is in this answer or unread. */
  const summaries = (answered: ReadonlyArray<Pick<PromptRow, "review_id">>) => {
    const ids = Arr.filterMap(answered, (prompt) =>
      Result.fromNullishOr(prompt.review_id, () => undefined),
    );

    return Arr.filterMap(Arr.dedupe(ids), (id) =>
      Result.map(
        Result.fromNullishOr(reviewRow(id), () => undefined),
        (review) => {
          const prompts = promptsOf(id);

          return {
            id,
            documentId: review.document_id,
            revision: review.revision,
            annotationIds: Arr.map(prompts, (prompt) => prompt.id),
            returned: Arr.filter(ids, (other) => other === id).length,
            unread: Arr.filter(prompts, isUnread).length,
            unreadable: stored(unreadablePagesOf(review.unreadable_json)),
          };
        },
      ),
    );
  };

  const annotationsOf = (
    sessionId: string,
    documentId: Option.Option<string>,
    reviewId: string,
  ) => {
    const review = reviewRow(reviewId);

    const prompts =
      review !== undefined &&
      review.session_id === sessionId &&
      Option.isSome(documentId) &&
      review.document_id === documentId.value
        ? Arr.filter(
            promptsOf(reviewId),
            (prompt) => prompt.session_id === sessionId && prompt.document_id === documentId.value,
          )
        : [];

    if (prompts.length === 0) {
      return unprocessable(
        "invalid_resolves",
        Option.isSome(documentId)
          ? `Review ${reviewId} does not belong to document ${documentId.value} in session ${sessionId}`
          : `Review ${reviewId} can only be resolved by an update to its own document`,
      );
    }

    const unread = Arr.filter(prompts, isUnread);

    if (unread.length > 0) {
      return unprocessable(
        "review_unread",
        `${unread.length} of ${prompts.length} pages of review ${reviewId} are unread: read them with manual_annotations first`,
        { reviewId, unread: Arr.map(unread, (prompt) => prompt.id) },
      );
    }

    const resolved = Arr.filter(prompts, isResolved);

    if (resolved.length > 0) {
      const revisions = Arr.filterMap(resolved, (prompt) =>
        Result.fromNullishOr(prompt.resolved_revision, () => undefined),
      );

      throw new AppError({
        status: 409,
        code: "review_already_resolved",
        message: `Review ${reviewId} was already resolved`,
        details: {
          reviewId,
          resolvedRevision: revisions.length > 0 ? Math.max(...revisions) : null,
        },
      });
    }

    return Arr.map(prompts, (prompt) => prompt.id);
  };

  const reviewIdOf = (id: string): Option.Option<string> =>
    isReviewId(id)
      ? Option.some(id)
      : Option.fromNullishOr(
          db.get<{ readonly review_id: string | SqlNull }>(
            "SELECT review_id FROM prompts WHERE id = ?",
            id,
          )?.review_id,
        );

  /**
   * `resolves` with every review id — and every annotation id belonging to a review — replaced by
   * all annotations of that review, enforcing the same review rules for both.
   */
  const expandResolves = (
    sessionId: string,
    documentId: Option.Option<string>,
    ids: ReadonlyArray<string>,
  ) =>
    Arr.dedupe(
      Arr.flatMap(ids, (id) =>
        Option.match(reviewIdOf(id), {
          onNone: () => [id],
          onSome: (reviewId) => annotationsOf(sessionId, documentId, reviewId),
        }),
      ),
    );

  /** Warnings for any mentioned review whose full page set is not present in this answer. */
  const incompleteWarnings = (
    answered: ReadonlyArray<Pick<PromptRow, "id" | "review_id" | "review_page">>,
    status: "pending" | "unresolved" | "all",
  ): ReadonlyArray<string> => {
    const reviewIds = Arr.dedupe(
      Arr.filterMap(answered, (prompt) => Result.fromNullishOr(prompt.review_id, () => undefined)),
    );

    return Arr.filterMap(reviewIds, (id) => {
      const prompts = db.all<{
        readonly id: string;
        readonly review_page: number;
        readonly status: PromptRow["status"];
      }>(
        "SELECT id, review_page, status FROM prompts WHERE review_id = ? ORDER BY review_page",
        id,
      );

      if (prompts.length === 0) return Result.failVoid;

      const returnedRows = Arr.filter(answered, (prompt) => prompt.review_id === id);
      const returnedIds = new Set(Arr.map(returnedRows, (prompt) => prompt.id));
      const missing = Arr.filter(prompts, (prompt) => !returnedIds.has(prompt.id));

      if (missing.length === 0) return Result.failVoid;

      const lastReturned = Arr.last(returnedRows);

      if (Option.isNone(lastReturned)) return Result.failVoid;

      const lastPage = lastReturned.value.review_page ?? -1;
      const missingPages = Arr.map(missing, (prompt) => prompt.review_page);
      const pageList = Arr.join(Arr.map(missingPages, String), ", ");
      const missingAfter = Arr.filter(missing, (prompt) => prompt.review_page > lastPage);
      const missingBefore = Arr.filter(missing, (prompt) => prompt.review_page < lastPage);
      const unread = Arr.filter(prompts, isUnread).length;
      const followStatus = status === "all" ? "all" : "unresolved";

      if (
        status === "pending" &&
        missingAfter.length > 0 &&
        missingBefore.length === 0 &&
        Arr.every(missingAfter, isUnread)
      ) {
        return Result.succeed(
          `Review ${id} is not complete: ${missing.length} of its ${prompts.length} pages are missing from this answer (pages ${pageList}; ${unread} unread). Call manual_annotations({"reviewId":"${id}"}) until every page is read before you revise the document.`,
        );
      }

      const nextCall = `manual_annotations({"reviewId":"${id}","status":"${followStatus}","after":"${lastReturned.value.id}"})`;
      const startCall = `manual_annotations({"reviewId":"${id}","status":"${followStatus}"})`;

      if (missingAfter.length > 0 && missingBefore.length === 0) {
        return Result.succeed(
          `Review ${id} is not complete: ${missing.length} of its ${prompts.length} pages are missing from this answer (pages ${pageList}). Call ${nextCall} to read the rest before you revise the document.`,
        );
      }

      if (missingAfter.length > 0) {
        return Result.succeed(
          `Review ${id} is not complete: ${missing.length} of its ${prompts.length} pages are missing from this answer (pages ${pageList}). Call ${nextCall} for the next pages, or ${startCall} to read from the start.`,
        );
      }

      return Result.succeed(
        `Review ${id} is not complete: ${missing.length} of its ${prompts.length} pages are missing from this answer (pages ${pageList}). Call ${startCall} to read from the start.`,
      );
    });
  };

  // ---------------------------------------------------------------- what the agent is told

  /**
   * What a note's page is made of: its image's digest and its ink's. Computed once and kept, so that
   * comparing review pages never holds more than one page's ink.
   */
  const contentSha = (promptId: string): Option.Option<string> =>
    Option.gen(function* () {
      const row = yield* Option.fromUndefinedOr(
        db.get<{
          readonly content_sha256: string | SqlNull;
          readonly image_sha256: string | SqlNull;
          readonly ink_json: string | SqlNull;
        }>(
          `SELECT p.content_sha256, b.sha256 AS image_sha256, p.ink_json
             FROM prompts p LEFT JOIN blobs b ON b.id = p.image_blob_id WHERE p.id = ?`,
          promptId,
        ),
      );

      if (row.content_sha256 !== null) return row.content_sha256;

      const imageSha = yield* Option.fromNullOr(row.image_sha256);
      const content = sha256(`${imageSha}\n${sha256(row.ink_json ?? "")}`);

      db.run("UPDATE prompts SET content_sha256 = ? WHERE id = ?", content, promptId);

      return content;
    });

  /** The review the same device submitted last before this one, of the same document revision. */
  const earlierReview = (review: ReviewRow): Option.Option<string> =>
    Option.map(
      Option.fromUndefinedOr(
        db.get<{ readonly id: string }>(
          `SELECT id FROM reviews
            WHERE device_id = ? AND document_id = ? AND revision = ? AND state = 'submitted' AND id <> ?
              AND (submitted_at < ? OR (submitted_at = ? AND rowid < (SELECT rowid FROM reviews WHERE id = ?)))
            ORDER BY submitted_at DESC, rowid DESC LIMIT 1`,
          review.device_id,
          review.document_id,
          review.revision,
          review.id,
          review.submitted_at ?? 0,
          review.submitted_at ?? 0,
          review.id,
        ),
      ),
      ({ id }) => id,
    );

  const titleOf = (review: ReviewRow) =>
    Result.getOrElse(
      Result.try(() => ports.requireRevision(review.document_id, review.revision).source.title),
      () => review.document_id,
    );

  /** One page compared with the same page of the earlier review. */
  const sinceEarlier = (
    earlier: string,
    page: number,
    sha: Option.Option<string>,
  ): "changed" | "unchanged" | "new" => {
    const before = db.get<{ readonly id: string }>(
      "SELECT id FROM prompts WHERE review_id = ? AND review_page = ?",
      earlier,
      page,
    );

    if (before === undefined) return "new";

    return Option.isSome(sha) && Option.contains(contentSha(before.id), sha.value)
      ? "unchanged"
      : "changed";
  };

  const pageList = (pages: ReadonlyArray<number>) =>
    pages.length === 0
      ? "none"
      : Arr.join(
          Arr.map(pages, (page) => `${page + 1}`),
          ", ",
        );

  /**
   * For each review these notes belong to: a line before each page image naming it for a person
   * (`Page 3 of 12 · "Title" v1 · review rvw_… · changed since rvw_…`, pages counted from 1), and
   * one summary of the whole review: its marked pages, and how they compare with the review the
   * same device sent before of the same revision.
   */
  const reading = (
    answered: ReadonlyArray<Pick<PromptRow, "id" | "review_id" | "review_page">>,
  ) => {
    const labels = new Map<string, string>();
    const summaries: Array<string> = [];

    const ids = Arr.dedupe(
      Arr.filterMap(answered, (prompt) => Result.fromNullishOr(prompt.review_id, () => undefined)),
    );

    for (const id of ids) {
      const review = reviewRow(id);

      if (review === undefined) continue;

      const title = titleOf(review);
      const earlier = earlierReview(review);

      const pages = Arr.map(
        db.all<{ readonly id: string; readonly review_page: number }>(
          "SELECT id, review_page FROM prompts WHERE review_id = ? ORDER BY review_page",
          id,
        ),
        (prompt) => {
          const since = Option.map(earlier, (other) =>
            sinceEarlier(other, prompt.review_page, contentSha(prompt.id)),
          );

          return { ...prompt, since };
        },
      );

      const doc = `"${title}" v${review.revision}`;
      const head = `${doc} · review ${id}`;

      for (const page of pages) {
        const compared = Option.match(
          Option.zipWith(page.since, earlier, (since, other) => ` · ${since} since ${other}`),
          { onNone: () => "", onSome: (text) => text },
        );

        labels.set(
          page.id,
          `Page ${page.review_page + 1} of ${review.page_count} · ${head}${compared}`,
        );
      }

      const marked = Arr.map(pages, (page) => page.review_page);
      const unreadable = stored(unreadablePagesOf(review.unreadable_json));

      const comparison = Option.match(earlier, {
        onNone: () => "",
        onSome: (other) => {
          const by = (kind: "changed" | "unchanged" | "new") =>
            Arr.filterMap(pages, (page) =>
              Option.contains(page.since, kind)
                ? Result.succeed(page.review_page)
                : Result.failVoid,
            );

          return ` Compared with ${other}, the review this tablet sent before of the same revision: changed pages ${pageList(by("changed"))}; unchanged pages ${pageList(by("unchanged"))}; newly marked pages ${pageList(by("new"))}.`;
        },
      });

      const left =
        unreadable.length === 0
          ? ""
          : ` The tablet could not read pages ${pageList(Arr.map(unreadable, ({ page }) => page))}: ask the user about them.`;

      summaries.push(
        `Review ${id} of ${doc}, ${review.page_count} pages: marked pages ${pageList(marked)}.${comparison}${left}`,
      );
    }

    return { labels, summaries };
  };

  return {
    reading,
    fileByHash,
    latestFile,
    recordFile,
    get,
    list,
    expireStale,
    nextExpiry,
    begin,
    replayedPage,
    addPage,
    submit,
    pageOf,
    summaries,
    incompleteWarnings,
    expandResolves,
  };
};
