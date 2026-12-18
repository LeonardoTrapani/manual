import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Effect, Option, Schema, type Scope } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, type HttpClient } from "effect/http";
import * as Str from "effect/String";

import { CHANGED_PAGES_IN_EVENT, EVENT_DEFINITIONS } from "../src/core/eventLog.ts";
import { overHttp, parsed, ReviewAnswer, reviewRoutes, SubmitAnswer } from "./fixtures/reviews.ts";
import { locusWireframePng } from "./fixtures/synth.ts";
import { Canvas } from "./fixtures/synth.ts";
import { sendPrompt, startHarness, type Harness } from "./helpers.ts";

/**
 * `annotation.created` for a tablet review: once, when the review is accepted, with the review's
 * id and the 1-based pages it changed (erasures included), numbers only; never again on a replay.
 */

/** Every field the event may carry: any other one fails the decoding. */
const Reported = Schema.Struct({
  annotationId: Schema.String,
  sessionId: Schema.String,
  deviceId: Schema.String,
  kind: Schema.Literals(["page", "lasso"]),
  documentId: Schema.NullOr(Schema.String),
  revision: Schema.NullOr(Schema.Int),
  sectionId: Schema.NullOr(Schema.String),
  pendingAnnotations: Schema.Int,
  reviewId: Schema.optional(Schema.String),
  changedPages: Schema.Array(Schema.Int).pipe(Schema.optional),
  changedPageCount: Schema.optional(Schema.Int),
});

const decodeReported = Schema.decodeEffect(Schema.fromJsonString(Reported), {
  onExcessProperty: "error",
});

type Json = Readonly<Record<string, Schema.Json>>;

const LOCAL = {
  source: "local",
  title: "Pocket guide",
  pageCount: 90,
  fileSha256: Str.repeat(64)("c"),
} as const;

describe("annotation.created for a review", () => {
  let h: Harness;

  beforeEach(() =>
    startHarness({}).then((started) => {
      h = started;
    }),
  );

  afterEach(() => h.close());

  const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient>) =>
    program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.runPromise);

  const routes = () => reviewRoutes(overHttp(h.url, h.deviceToken));

  /** The events written so far, oldest first. */
  const reported = () =>
    Effect.forEach(
      h.app.db.sql
        .exec<{ readonly data_json: string }>(
          "SELECT data_json FROM events WHERE name = 'annotation.created' ORDER BY seq",
        )
        .toArray(),
      (row) =>
        Effect.map(decodeReported(row.data_json), (event) => ({
          annotationId: event.annotationId,
          documentId: event.documentId,
          revision: event.revision,
          reviewId: event.reviewId,
          changedPages: event.changedPages,
          changedPageCount: event.changedPageCount,
        })),
      { concurrency: 1 },
    );

  /** Begins a review of a local PDF, sends its marked pages (zero-based), and submits it. */
  const submitted = (clientId: string, pages: ReadonlyArray<number>, extra: Json = {}) =>
    Effect.gen(function* () {
      const begin = routes().begin({
        clientId,
        createdAt: "2026-12-18T10:00:00Z",
        ...LOCAL,
        pages: Arr.map(pages, (page) => ({ page, clientId: `${clientId}-p${page}` })),
        ...extra,
      });

      const begun = yield* Effect.flatMap(begin, (answer) => parsed(answer, ReviewAnswer));
      const canvas = new Canvas(612, 792);

      canvas.line(80, 100, 300, 100, 3);

      yield* Effect.forEach(
        pages,
        (page) =>
          routes().upload(begun.review.id, page, {
            clientId: `${clientId}-p${page}`,
            image: canvas.png(),
            ink: '{"strokes":[[[1,1],[2,3]]]}',
          }),
        { concurrency: 1 },
      );

      const submit = routes().submit(begun.review.id);

      return yield* Effect.flatMap(submit, (answer) => parsed(answer, SubmitAnswer));
    });

  it("names the review and its changed pages once, erasures included, and not on a replay", () =>
    run(
      Effect.gen(function* () {
        // Pages 1 and 3 marked, page 5 left out as unreadable.
        const { review: first } = yield* submitted("events-a", [0, 2], {
          unreadable: [{ page: 4, reason: "locked" }],
        });

        // Page 2 marked, and the marks of page 1 erased.
        const { review: second } = yield* submitted("events-b", [1], { cleared: [{ page: 0 }] });

        // The marks of page 3 erased, and nothing marked.
        const { review: erasing } = yield* submitted("events-c", [], { cleared: [{ page: 2 }] });

        // The tablet asks again: the review was accepted already, and nothing is written.
        const replay = yield* Effect.flatMap(routes().submit(second.id), (answer) =>
          parsed(answer, SubmitAnswer),
        );

        assert.ok(replay.replayed);

        const events = yield* reported();

        assert.deepEqual(events, [
          {
            annotationId: first.prompts[0]?.id ?? "",
            documentId: first.documentId,
            revision: first.revision,
            reviewId: first.id,
            changedPages: [1, 3, 5],
            changedPageCount: 3,
          },
          {
            annotationId: second.prompts[0]?.id ?? "",
            documentId: second.documentId,
            revision: second.revision,
            reviewId: second.id,
            changedPages: [1, 2],
            changedPageCount: 2,
          },
          {
            annotationId: erasing.id,
            documentId: erasing.documentId,
            revision: erasing.revision,
            reviewId: erasing.id,
            changedPages: [3],
            changedPageCount: 1,
          },
        ]);
      }),
    ));

  it(`lists at most ${CHANGED_PAGES_IN_EVENT} pages and counts them all`, () =>
    run(
      Effect.gen(function* () {
        // Page 1 marked; pages 11 to 80 left out as unreadable: 71 pages.
        const unreadable = Arr.map(Arr.range(10, 79), (page) => ({ page, reason: "too_large" }));

        yield* submitted("events-many", [0], { unreadable });

        const events = yield* reported();
        const last = Arr.last(events);
        const pages = Option.flatMap(last, (event) => Option.fromUndefinedOr(event.changedPages));

        const count = Option.flatMap(last, (event) =>
          Option.fromUndefinedOr(event.changedPageCount),
        );

        assert.deepEqual(
          pages,
          Option.some([1, ...Arr.range(11, 11 + CHANGED_PAGES_IN_EVENT - 2)]),
        );
        assert.deepEqual(count, Option.some(71));
      }),
    ));

  it("keeps a single note's event as it was, and publishes the new fields as optional", () =>
    run(
      Effect.gen(function* () {
        const note = {
          clientId: "events-note",
          kind: "page",
          target: { pageKey: "pk_events-note", projectKey: "locus" },
          page: { fileKind: "NOTE", page: 0 },
        };

        const sent = yield* Effect.promise(() => sendPrompt(h, note, locusWireframePng()));

        assert.equal(sent.status, 202);

        const events = yield* reported();
        const only = Arr.last(events);

        assert.deepEqual(
          Option.map(only, (event) => [event.reviewId, event.changedPages, event.changedPageCount]),
          Option.some([undefined, undefined, undefined]),
        );

        const definition = Arr.findFirst(
          EVENT_DEFINITIONS,
          (entry) => entry.name === "annotation.created",
        );

        const schema = Option.getOrThrow(definition).payloadSchema;

        assert.equal(schema.additionalProperties, false);
        assert.deepEqual(schema.properties.changedPages.items, { type: "integer", minimum: 1 });
        assert.equal(schema.properties.changedPages.maxItems, CHANGED_PAGES_IN_EVENT);
        assert.equal(schema.properties.reviewId.type, "string");
        assert.equal(schema.properties.changedPageCount.type, "integer");
        assert.ok(!Arr.contains(schema.required, "reviewId"));
        assert.ok(!Arr.contains(schema.required, "changedPages"));
        assert.ok(!Arr.contains(schema.required, "changedPageCount"));
      }),
    ));
});
