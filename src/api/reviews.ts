// The device routes of the whole-plan review: its PDF, and the review the tablet sends back. Every
// route may be repeated after a lost answer or a restart (docs/PROTOCOL.md).

import { Effect, Option, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import type { Blobs } from "../core/blobs.ts";
import { AppError, attempt } from "../core/errors.ts";
import type { Store } from "../core/store.ts";
import type { PdfFiles } from "../files/pdfFiles.ts";
import type { ReviewPdf } from "../files/reviewPdf.ts";
import type { WebhookEvents } from "../mcp/events.ts";
import type { Inbox } from "../mcp/inbox.ts";
import { DeviceRoute, LIMITS, ReviewCreateRequest, ReviewPageMeta } from "../protocol/device.ts";
import { inkPart, metaPart, requiredImage, uploadForm } from "./uploads.ts";
import { jsonResponse, NOSNIFF, readJson } from "./web.ts";

interface Services {
  readonly store: Store;
  readonly blobs: (typeof Blobs)["Service"];
  readonly inbox: (typeof Inbox)["Service"];
  readonly events: (typeof WebhookEvents)["Service"];
  readonly reviewPdf: (typeof ReviewPdf)["Service"];
  readonly pdfFiles: (typeof PdfFiles)["Service"];
}

/** Ends the reviews whose time is up, so that no route ever sees one as still uploading. */
export const expireReviews = ({ blobs, store }: Pick<Services, "blobs" | "store">) =>
  Effect.flatMap(attempt(store.reviews.expireStale), (deleted) =>
    deleted > 0 ? blobs.scheduleSweep : Effect.void,
  );

/** Fails as soon as `signal` aborts, so racing against it interrupts in-flight measurement. */
const aborted = (signal: AbortSignal) =>
  Effect.callback<never, AppError>((resume) => {
    const fail = () =>
      resume(
        Effect.fail(
          new AppError({ status: 499, code: "request_aborted", message: "Request aborted" }),
        ),
      );

    if (signal.aborted) {
      fail();

      return;
    }

    signal.addEventListener("abort", fail, { once: true });

    return Effect.sync(() => {
      signal.removeEventListener("abort", fail);
    });
  });

const withSignal = <A, E, R>(signal: AbortSignal, effect: Effect.Effect<A, E, R>) =>
  Effect.raceFirst(effect, aborted(signal));

/** The review PDF recorded last for a revision; prepared single-flight if missing, or on `refresh`. */
const reviewFile = (
  { reviewPdf }: Services,
  signal: AbortSignal,
  documentId: string,
  revision: number,
  refresh: boolean,
) => withSignal(signal, reviewPdf.prepare(documentId, revision, refresh));

/**
 * The PDF, made again from the stored renders. The headers say what was recorded: a tablet that gets
 * other bytes notices, and asks for a refresh.
 */
const pdfResponse = (
  services: Services,
  signal: AbortSignal,
  documentId: string,
  revision: number,
) =>
  Effect.gen(function* () {
    const { sha256 } = yield* reviewFile(services, signal, documentId, revision, false);
    const pdf = yield* services.reviewPdf.stream(documentId, revision);

    return new Response(pdf, {
      headers: {
        ...NOSNIFF,
        "Content-Type": "application/pdf",
        ETag: `"${sha256}"`,
        "X-Manual-SHA256": sha256,
        "Cache-Control": "private, no-cache",
      },
    });
  });

/** A PDF document's revision exactly as the agent uploaded it: the file the tablet opens. */
const originalResponse = ({ pdfFiles }: Services, documentId: string, revision: number) =>
  Effect.map(
    pdfFiles.stream(documentId, revision),
    (original) =>
      new Response(original.body, {
        headers: {
          ...NOSNIFF,
          "Content-Type": "application/pdf",
          "Content-Length": String(original.byteLength),
          ETag: `"${original.sha256}"`,
          "X-Manual-SHA256": original.sha256,
          "Cache-Control": "private, no-cache",
        },
      }),
  );

const isPdfDocument = ({ store }: Services, documentId: string) =>
  attempt(() => store.documentDetail(documentId).kind === "pdf");

const begin = ({ store }: Services, request: Request, deviceId: string) =>
  Effect.gen(function* () {
    const body = yield* readJson(request, LIMITS.jsonBytes);

    const announced = yield* Schema.decodeUnknownEffect(ReviewCreateRequest)(body).pipe(
      Effect.mapError(
        (error) => new AppError({ status: 422, code: "invalid_review", message: error.message }),
      ),
    );

    const { replayed, review } = yield* attempt(() => store.reviews.begin(deviceId, announced));

    return yield* jsonResponse({ review }, replayed ? 200 : 201);
  });

/** Stores a page once: a retry is answered from its row, before any bytes are written again. */
const uploadPage = (
  { blobs, store }: Services,
  request: Request,
  target: { readonly deviceId: string; readonly reviewId: string; readonly page: number },
) =>
  Effect.gen(function* () {
    const form = yield* uploadForm(request, "meta, image[, ink]");
    const meta = yield* metaPart(form, ReviewPageMeta, "invalid_review");
    const ink = yield* inkPart(form);
    const image = yield* requiredImage(form);
    const upload = { ...target, meta, ink };
    const replayed = yield* attempt(() => store.reviews.replayedPage({ ...upload, image }));

    if (Option.isSome(replayed)) return yield* jsonResponse({ review: replayed.value });

    const added = yield* blobs.stage(image).pipe(
      Effect.flatMap((staged) =>
        attempt(() => store.reviews.addPage({ ...upload, image: staged })),
      ),
      Effect.scoped,
    );

    return yield* jsonResponse({ review: added.review }, added.replayed ? 200 : 202);
  });

const submit = (services: Services, deviceId: string, reviewId: string) =>
  Effect.gen(function* () {
    const { replayed, review } = yield* attempt(() =>
      services.store.reviews.submit(deviceId, reviewId),
    );

    if (!replayed) {
      yield* services.inbox.changed;
      yield* services.events.wake;
    }

    return yield* jsonResponse({ review, replayed });
  });

const routes = (services: Services, request: Request, url: URL, deviceId: string) => {
  const { reviews } = services.store;

  const latestOr = (documentId: string, revision: string) =>
    revision === "latest"
      ? attempt(() => services.store.documentDetail(documentId).latestRevision)
      : Effect.succeed(Number(revision));

  return [
    [
      "GET",
      DeviceRoute.reviewFile,
      ([documentId = "", revision = ""]: ReadonlyArray<string>) =>
        Effect.all([latestOr(documentId, revision), isPdfDocument(services, documentId)], {
          concurrency: 1,
        }).pipe(
          Effect.flatMap(([number, pdf]) =>
            pdf
              ? Effect.flatMap(
                  attempt(() => services.store.pdfs.reviewFile(documentId, number)),
                  (file) => jsonResponse({ reviewFile: file }),
                )
              : Effect.flatMap(
                  reviewFile(
                    services,
                    request.signal,
                    documentId,
                    number,
                    url.searchParams.get("refresh") === "1",
                  ),
                  (file) => jsonResponse({ reviewFile: { kind: "plan", ...file } }),
                ),
          ),
        ),
    ],
    [
      "GET",
      DeviceRoute.reviewPdf,
      ([documentId = "", revision = ""]: ReadonlyArray<string>) =>
        Effect.flatMap(isPdfDocument(services, documentId), (pdf) =>
          pdf
            ? originalResponse(services, documentId, Number(revision))
            : pdfResponse(services, request.signal, documentId, Number(revision)),
        ),
    ],
    [
      "GET",
      DeviceRoute.originalPdf,
      ([documentId = "", revision = ""]: ReadonlyArray<string>) =>
        originalResponse(services, documentId, Number(revision)),
    ],
    [
      "GET",
      DeviceRoute.reviewFileByHash,
      ([hash = ""]: ReadonlyArray<string>) =>
        // An uploaded PDF first: plan review files can never have the same bytes.
        Effect.flatMap(
          attempt(() => services.store.pdfs.reviewFileByHash(hash)),
          (pdf) =>
            Option.match(pdf, {
              onSome: (file) => jsonResponse({ reviewFile: file }),
              onNone: () =>
                Effect.flatMap(
                  attempt(() => reviews.fileByHash(hash)),
                  (file) => jsonResponse({ reviewFile: { kind: "plan", ...file } }),
                ),
            }),
        ),
    ],
    ["POST", DeviceRoute.reviews, () => begin(services, request, deviceId)],
    [
      "GET",
      DeviceRoute.reviews,
      () =>
        Effect.flatMap(
          attempt(() =>
            reviews.list(deviceId, Option.fromNullOr(url.searchParams.get("documentId"))),
          ),
          (found) => jsonResponse({ reviews: found }),
        ),
    ],
    [
      "GET",
      DeviceRoute.review,
      ([id = ""]: ReadonlyArray<string>) =>
        Effect.flatMap(
          attempt(() => reviews.get(deviceId, id)),
          (review) => jsonResponse({ review }),
        ),
    ],
    [
      "POST",
      DeviceRoute.reviewPage,
      ([reviewId = "", page = ""]: ReadonlyArray<string>) =>
        uploadPage(services, request, { deviceId, reviewId, page: Number(page) }),
    ],
    [
      "POST",
      DeviceRoute.reviewSubmit,
      ([reviewId = ""]: ReadonlyArray<string>) => submit(services, deviceId, reviewId),
    ],
  ] as const;
};

/** The answer to a request for one of these routes; none when it is for another. */
export const reviewRoute = (services: Services, request: Request, url: URL, deviceId: string) =>
  Option.map(
    Arr.findFirst(
      routes(services, request, url, deviceId),
      ([method, pattern]) => method === request.method && pattern.test(url.pathname),
    ),
    ([, pattern, run]) =>
      Effect.andThen(
        expireReviews(services),
        run(
          Str.match(pattern)(url.pathname).pipe(
            Option.map((match) => Arr.drop(match, 1)),
            Option.getOrElse(() => []),
          ),
        ),
      ),
  );
