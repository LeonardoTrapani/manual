// The tablet's side of a whole-plan review, as docs/PROTOCOL.md describes it. Answers are read with
// schemas that allow no other field: the plugin is built against exactly these names.

import longPlan from "../../packages/supernote-simulator/fixtures/longplan/v1.json" with { type: "json" };
import { Effect, Schema } from "effect";
import * as Arr from "effect/Array";
import { HttpClient, HttpClientRequest } from "effect/http";
import { jsonText } from "../../src/core/json.ts";

type Json = Readonly<Record<string, Schema.Json>>;

/** The launch plan of the simulator: 12 sections, each one a figure. */
export const LONG_PLAN = longPlan;

const ReviewPage = Schema.Struct({
  page: Schema.Int,
  sectionId: Schema.String,
  sectionTitle: Schema.String,
  sectionPage: Schema.Int,
  sectionPages: Schema.Int,
  sourceTop: Schema.Int,
  sourceHeight: Schema.Int,
  pageTop: Schema.Int,
});

const ReviewFile = Schema.Struct({
  kind: Schema.Literal("plan"),
  documentId: Schema.String,
  sessionId: Schema.String,
  title: Schema.String,
  revision: Schema.Int,
  latestRevision: Schema.Int,
  createdAt: Schema.String,
  sha256: Schema.String,
  byteLength: Schema.Int,
  pageCount: Schema.Int,
  pageWidth: Schema.Literal(1404),
  pageHeight: Schema.Literal(1872),
  pages: Schema.Array(ReviewPage),
  pdf: Schema.String,
});

export type ReviewFile = typeof ReviewFile.Type;

const Unreadable = Schema.Struct({ page: Schema.Int, reason: Schema.String });

const Prompt = Schema.Struct({
  id: Schema.String,
  clientId: Schema.String,
  kind: Schema.String,
  status: Schema.String,
  reason: Schema.NullOr(Schema.String),
  sessionId: Schema.String,
  documentId: Schema.NullOr(Schema.String),
  revision: Schema.NullOr(Schema.Int),
  sectionId: Schema.NullOr(Schema.String),
  resolvedRevision: Schema.NullOr(Schema.Int),
  createdAt: Schema.String,
});

const Review = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^rvw_/u)),
  clientId: Schema.String,
  state: Schema.Literals(["uploading", "submitted", "expired"]),
  source: Schema.Literals(["manual", "local"]),
  title: Schema.String,
  documentId: Schema.String,
  sessionId: Schema.String,
  revision: Schema.Int,
  fileSha256: Schema.String,
  pageCount: Schema.Int,
  expected: Schema.Array(Schema.Int),
  received: Schema.Array(Schema.Int),
  missing: Schema.Array(Schema.Int),
  unreadable: Schema.Array(Unreadable),
  cleared: Schema.Array(Schema.Struct({ page: Schema.Int })),
  prompts: Schema.Array(Prompt),
  resolvedRevision: Schema.NullOr(Schema.Int),
  createdAt: Schema.String,
  submittedAt: Schema.NullOr(Schema.String),
});

export const FileAnswer = Schema.Struct({ reviewFile: ReviewFile });

export const ReviewAnswer = Schema.Struct({ review: Review });

export const SubmitAnswer = Schema.Struct({ review: Review, replayed: Schema.Boolean });

export const ReviewsAnswer = Schema.Struct({ reviews: Schema.Array(Review) });

const Refusal = Schema.Struct({
  error: Schema.Struct({
    code: Schema.String,
    details: Schema.optional(Schema.Struct({ missing: Schema.Array(Schema.Int) })),
  }),
});

/** What `manual_annotations` says of the reviews it answers with. */
export const ReviewedNotes = Schema.Struct({
  annotations: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      review: Schema.optional(
        Schema.Struct({
          id: Schema.String,
          page: Schema.Int,
          pageCount: Schema.Int,
          pages: Schema.Array(Schema.Int),
          unreadable: Schema.Array(Unreadable),
          /** Left out for a review of a PDF, whose pages are no sections. */
          source: Schema.optional(ReviewPage),
        }),
      ),
    }),
  ),
  reviews: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      documentId: Schema.String,
      revision: Schema.Int,
      annotationIds: Schema.Array(Schema.String),
      returned: Schema.Int,
      unread: Schema.Int,
      unreadable: Schema.Array(Unreadable),
    }),
  ),
  remaining: Schema.Int,
});

export interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

export const parsed = <S extends Schema.Top & Schema.Decoder<unknown>>(answer: Answer, schema: S) =>
  Schema.decodeEffect(Schema.fromJsonString(schema), { onExcessProperty: "error" })(
    new TextDecoder().decode(answer.bytes),
  );

/** Status, code and missing pages of a refused request. */
export const refused = (answer: Answer) =>
  Effect.map(
    Schema.decodeEffect(Schema.fromJsonString(Refusal))(new TextDecoder().decode(answer.bytes)),
    ({ error }) => ({
      status: answer.status,
      code: error.code,
      missing: error.details?.missing ?? [],
    }),
  );

interface Call {
  readonly method?: "GET" | "POST";
  readonly json?: string;
  readonly form?: FormData;
}

/** Sends one request as the tablet with this token, over HTTP. */
export const overHttp =
  (url: string, token: string) =>
  (path: string, { form, json, method = "GET" }: Call = {}) =>
    Effect.gen(function* () {
      const bare = HttpClientRequest.make(method)(`${url}${path}`).pipe(
        HttpClientRequest.bearerToken(token),
      );

      const withJson =
        json === undefined ? bare : HttpClientRequest.bodyText(bare, json, "application/json");

      const whole = form === undefined ? withJson : HttpClientRequest.bodyFormData(bare, form);

      const response = yield* HttpClient.execute(whole);
      const bytes = yield* response.arrayBuffer;

      return {
        status: response.status,
        headers: new Headers(response.headers),
        bytes: new Uint8Array(bytes),
      } satisfies Answer;
    });

export interface PageUpload {
  readonly clientId: string;
  readonly image: Uint8Array;
  readonly ink?: string;
}

const pageForm = ({ clientId, image, ink }: PageUpload) =>
  Effect.map(jsonText({ clientId, page: { width: 1404, height: 1872 } }), (meta) => {
    const form = new FormData();

    form.set("meta", meta);
    form.set("image", new Blob([new Uint8Array(image)], { type: "image/png" }), "page.png");

    if (ink !== undefined) form.set("ink", ink);

    return form;
  });

/** Every review route, over whatever carries the requests. */
export const reviewRoutes = <E, R>(
  ask: (path: string, call?: Call) => Effect.Effect<Answer, E, R>,
) => {
  const at = "/v1/device";

  return {
    file: (documentId: string, revision: number | "latest", query = "") =>
      ask(`${at}/documents/${documentId}/revisions/${revision}/review${query}`),
    pdf: (documentId: string, revision: number) =>
      ask(`${at}/documents/${documentId}/revisions/${revision}/review.pdf`),
    fileByHash: (hash: string) => ask(`${at}/review-files/${hash}`),
    begin: (body: Json) =>
      Effect.flatMap(jsonText(body), (text) =>
        ask(`${at}/reviews`, { method: "POST", json: text }),
      ),
    upload: (reviewId: string, page: number, upload: PageUpload) =>
      Effect.flatMap(pageForm(upload), (form) =>
        ask(`${at}/reviews/${reviewId}/pages/${page}`, { method: "POST", form }),
      ),
    submit: (reviewId: string) => ask(`${at}/reviews/${reviewId}/submit`, { method: "POST" }),
    get: (reviewId: string) => ask(`${at}/reviews/${reviewId}`),
    list: (documentId: string) => ask(`${at}/reviews?documentId=${documentId}`),
  };
};

/** The body of a review of these pages of a file, each with a clientId of its own. */
export const announcement = (file: ReviewFile, clientId: string, pages: ReadonlyArray<number>) => ({
  clientId,
  createdAt: "2026-12-16T10:00:00Z",
  documentId: file.documentId,
  revision: file.revision,
  fileSha256: file.sha256,
  pages: Arr.map(pages, (page) => ({ page, clientId: `${clientId}-p${page}` })),
});
