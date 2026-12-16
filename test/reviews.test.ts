import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { Effect, FileSystem, Option, Order, Queue, Result, Schema, type Scope } from "effect";
import * as Rec from "effect/Record";
import * as Arr from "effect/Array";
import { FetchHttpClient, type HttpClient } from "effect/http";
import * as Str from "effect/String";
import { sha256 } from "../src/core/ids.ts";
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
  ReviewsAnswer,
  SubmitAnswer,
  type Answer,
  type PageUpload,
  type ReviewFile,
} from "./fixtures/reviews.ts";
import { Canvas } from "./fixtures/synth.ts";
import { deviceGet, sendPrompt, startHarness, tool, type Harness } from "./helpers.ts";

/**
 * A whole-plan review over real HTTP and MCP: what the tablet sends in several requests, the agent gets
 * as one set, once, whatever is interrupted or repeated in between.
 */

const DAY = 24 * 60 * 60 * 1000;

/** Pages 2, 6 and 11 of the plan, as the user counts them. */
const MARKED = [1, 5, 10];

const ONE = { concurrency: 1 } as const;

const Published = Schema.Struct({ documentId: Schema.String, revision: Schema.Int });

const Updated = Schema.Struct({
  status: Schema.Literal("updated"),
  documentId: Schema.String,
  revision: Schema.Int,
  merged: Schema.Boolean,
});

const Sent = Schema.Struct({
  prompt: Schema.Struct({ id: Schema.String, sessionId: Schema.String }),
});

const ToolError = Schema.Struct({ error: Schema.String });

const Drawn = Schema.Struct({
  annotations: Schema.Array(Schema.Struct({ ink: Schema.Unknown, page: Schema.Unknown })),
});

const Content = Schema.Array(
  Schema.Struct({ type: Schema.String, data: Schema.optional(Schema.String) }),
);

const Revisions = Schema.Struct({
  document: Schema.Struct({
    revisions: Schema.Array(
      Schema.Struct({ revision: Schema.Int, resolves: Schema.Array(Schema.String) }),
    ),
  }),
});

const Stale = Schema.Struct({
  annotations: Schema.Array(Schema.Struct({ target: Schema.Struct({ stale: Schema.Boolean }) })),
});

/** The page with a stroke that only it has. */
const marked = (page: number) => {
  const canvas = new Canvas(351, 468);

  canvas.line(20, 20 + page * 10, 300, 60 + page * 10, 2);

  return canvas.png();
};

const inkOf = (page: number) => `{"strokes":[[[${page},1],[2,3]]]}`;

const uploadOf = (clientId: string, page: number) => ({
  clientId: `${clientId}-p${page}`,
  image: marked(page),
  ink: inkOf(page),
});

/** A review without the delivery status of its prompts, which moves on by itself. */
const settled = <R extends { readonly prompts: ReadonlyArray<{ readonly status: string }> }>(
  review: R,
) => ({ ...review, prompts: Arr.map(review.prompts, ({ status: _status, ...prompt }) => prompt) });

const statuses = Arr.map(({ status }: { readonly status: number }) => status);

describe("a whole-plan review", () => {
  let h: Harness;

  const start = (options: Parameters<typeof startHarness>[0]) =>
    startHarness(options).then((started) => {
      h = started;
    });

  beforeEach(() => start({ host: "none" }));

  afterEach(() => h.close());

  const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient>) =>
    program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.runPromise);

  const tablet = (token = h.deviceToken) => reviewRoutes(overHttp(h.url, token));

  const called = <S extends Schema.Top & Schema.Decoder<unknown>>(
    name: string,
    args: Readonly<Record<string, Schema.Json>>,
    schema: S,
  ) =>
    Effect.promise(() => tool(h, name, args)).pipe(
      Effect.flatMap(({ data }) =>
        Schema.decodeUnknownEffect(schema, { onExcessProperty: "ignore" })(data),
      ),
    );

  const fileOf = (documentId: string, revision: number | "latest" = "latest") =>
    Effect.flatMap(tablet().file(documentId, revision), (answer) =>
      parsed(answer, FileAnswer),
    ).pipe(Effect.map(({ reviewFile }) => reviewFile));

  /** The launch plan, published, and its review PDF. */
  const launchPlan = (extra: Readonly<Record<string, Schema.Json>> = { projectKey: "locus" }) =>
    Effect.gen(function* () {
      const { documentId } = yield* called("manual_publish", { ...LONG_PLAN, ...extra }, Published);

      return yield* fileOf(documentId);
    });

  const begun = (file: ReviewFile, clientId: string, pages: ReadonlyArray<number> = MARKED) =>
    Effect.flatMap(tablet().begin(announcement(file, clientId, pages)), (answer) =>
      parsed(answer, ReviewAnswer),
    ).pipe(Effect.map(({ review }) => review));

  const uploadAll = (reviewId: string, clientId: string, pages: ReadonlyArray<number> = MARKED) =>
    Effect.forEach(pages, (page) => tablet().upload(reviewId, page, uploadOf(clientId, page)), ONE);

  const reviewed = (file: ReviewFile, clientId: string, pages: ReadonlyArray<number> = MARKED) =>
    Effect.gen(function* () {
      const review = yield* begun(file, clientId, pages);

      yield* uploadAll(review.id, clientId, pages);

      return yield* Effect.flatMap(tablet().submit(review.id), (answer) =>
        parsed(answer, SubmitAnswer),
      );
    });

  const notes = (args: Readonly<Record<string, Schema.Json>> = {}) =>
    called("manual_annotations", args, ReviewedNotes);

  const count = (table: "prompts" | "reviews" | "review_pages" | "blobs") =>
    h.app.db.all(`SELECT * FROM ${table}`).length;

  const eventsNamed = (name: string) =>
    h.app.db.all<{ readonly data_json: string }>("SELECT * FROM events WHERE name = ?", name);

  /** Everything the agent and the other screens of the tablet can see. */
  const visible = (file: ReviewFile) =>
    Effect.promise(() =>
      Promise.all([
        deviceGet(h, `/v1/device/documents/${file.documentId}`),
        deviceGet(h, `/v1/device/documents/${file.documentId}/revisions/${file.revision}`),
        deviceGet(h, `/v1/device/sessions/${file.sessionId}`),
        tool(h, "manual_list", {}),
        tool(h, "manual_annotations", {}),
      ]),
    ).pipe(
      Effect.map((answers) => [
        Arr.map(answers, (answer) => ("data" in answer ? answer.data : answer.body)),
        count("prompts"),
        eventsNamed("annotation.created").length,
        h.app.db.all("SELECT * FROM deliveries"),
      ]),
    );

  it("is invisible until it is sent, then one set, one event, one inbox change and one revision", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan();
        const before = yield* visible(file);
        const heard = yield* Queue.unbounded<string>();

        const client = yield* Effect.acquireRelease(
          Effect.sync(() => new Client({ name: "review-test", version: "1.0.0" })),
          (open) => Effect.promise(() => open.close()),
        );

        client.setNotificationHandler(ResourceUpdatedNotificationSchema, ({ params }) => {
          Queue.offerUnsafe(heard, params.uri);
        });
        yield* Effect.promise(() =>
          client
            .connect(
              new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`), {
                requestInit: {
                  headers: { authorization: `Bearer ${h.agentToken}`, "manual-events": "inbox" },
                },
              }),
            )
            .then(() => client.subscribeResource({ uri: "manual://inbox" })),
        );

        const unreadable = [{ page: 7, reason: "unsupported_element" }];
        const body = { ...announcement(file, "review-main-1", MARKED), unreadable };
        const started = yield* tablet().begin(body);
        const { review } = yield* parsed(started, ReviewAnswer);

        assert.equal(started.status, 201);
        assert.deepEqual(
          [review.state, review.expected, review.received, review.missing, review.prompts],
          ["uploading", MARKED, [], MARKED, []],
        );

        const uploads = yield* uploadAll(review.id, "review-main-1", [10, 1, 5]);

        assert.deepEqual(statuses(uploads), [202, 202, 202]);

        const last = yield* Effect.flatMap(tablet().get(review.id), (answer) =>
          parsed(answer, ReviewAnswer),
        );

        assert.deepEqual([last.review.received, last.review.missing], [MARKED, []]);

        const uploaded = yield* visible(file);

        assert.deepEqual(uploaded, before, "nothing else knows of the review yet");

        const sent = yield* tablet().submit(review.id);
        const submitted = yield* parsed(sent, SubmitAnswer);
        const prompts = submitted.review.prompts;

        assert.equal(sent.status, 200);
        assert.equal(submitted.replayed, false);
        assert.deepEqual([submitted.review.state, submitted.review.missing], ["submitted", []]);
        assert.deepEqual(submitted.review.unreadable, unreadable);
        assert.deepEqual(
          Arr.map(prompts, ({ kind, revision, sectionId }) => [kind, revision, sectionId]),
          Arr.map(MARKED, (page) => ["page", 1, LONG_PLAN.sections[page]?.id]),
          "the server's page map says which section each page is",
        );

        const ids = Arr.map(prompts, ({ id }) => id);
        const events = eventsNamed("annotation.created");

        const event = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
          events[0]?.data_json ?? "",
        );

        assert.equal(events.length, 1, "one event for the whole review");
        assert.deepEqual(event, {
          annotationId: ids[0],
          sessionId: file.sessionId,
          deviceId: h.app.store.authenticate(h.deviceToken, "device"),
          kind: "page",
          documentId: file.documentId,
          revision: 1,
          sectionId: LONG_PLAN.sections[1]?.id,
          pendingAnnotations: 3,
        });

        const uri = yield* Queue.take(heard).pipe(Effect.timeout("5 seconds"));
        const more = yield* Queue.take(heard).pipe(Effect.timeoutOption("300 millis"));

        assert.equal(uri, "manual://inbox");
        assert.equal(more._tag, "None", "one inbox change");

        const early = yield* called(
          "manual_update",
          {
            documentId: file.documentId,
            baseRevision: 1,
            sections: LONG_PLAN.sections,
            resolves: [review.id],
          },
          ToolError,
        );

        assert.equal(early.error, "review_unread");

        const answer = yield* Effect.promise(() => tool(h, "manual_annotations", {}));
        const read = yield* Schema.decodeUnknownEffect(ReviewedNotes)(answer.data);

        assert.deepEqual(read.reviews, [
          {
            id: review.id,
            documentId: file.documentId,
            revision: 1,
            annotationIds: ids,
            returned: 3,
            unread: 0,
            unreadable,
          },
        ]);
        assert.equal(read.remaining, 0);
        assert.deepEqual(
          read.annotations,
          Arr.map(MARKED, (page, index) => ({
            id: ids[index],
            review: {
              id: review.id,
              page,
              pageCount: 12,
              pages: MARKED,
              unreadable,
              source: file.pages[page],
            },
          })),
        );
        const drawn = yield* Schema.decodeUnknownEffect(Drawn)(answer.data);

        assert.deepEqual(
          Arr.map(drawn.annotations, ({ ink, page }) => [ink, page]),
          Arr.map(MARKED, (page) => [
            {
              strokes: [
                [
                  [page, 1],
                  [2, 3],
                ],
              ],
            },
            { fileKind: "DOC", page, width: 1404, height: 1872 },
          ]),
        );
        const content = yield* Schema.decodeUnknownEffect(Content)(answer.result.content);

        assert.deepEqual(
          Arr.filterMap(content, ({ data, type }) =>
            type === "image" && data !== undefined ? Result.succeed(data) : Result.failVoid,
          ),
          Arr.map(MARKED, (page) => marked(page).toString("base64")),
          "the images, in page order",
        );

        const updated = yield* called(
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

        const done = yield* Effect.flatMap(tablet().get(review.id), (found) =>
          parsed(found, ReviewAnswer),
        );

        assert.equal(done.review.resolvedRevision, 2);
        assert.deepEqual(
          Arr.map(done.review.prompts, ({ resolvedRevision, status }) => [
            status,
            resolvedRevision,
          ]),
          Arr.map(MARKED, () => ["resolved", 2]),
        );

        const document = yield* Effect.promise(() =>
          deviceGet(h, `/v1/device/documents/${file.documentId}`),
        );

        const revisions = yield* Schema.decodeUnknownEffect(Revisions)(document.body);

        assert.deepEqual(
          Arr.map(revisions.document.revisions, ({ resolves, revision }) => [revision, resolves]),
          [
            [1, []],
            [2, ids],
          ],
        );
        assert.equal(document.body.document.revisions.length, 2, "one review, one revision");
      }),
    ));

  it("wakes the agent's thread once, however often it is sent", () =>
    run(
      Effect.gen(function* () {
        yield* Effect.promise(() => h.close().then(() => start({})));

        const blank = yield* Effect.promise(() =>
          sendPrompt(
            h,
            {
              clientId: "wake-note-0001",
              kind: "page",
              target: { pageKey: "pk_wake", projectKey: "locus" },
              page: { fileKind: "NOTE", page: 0 },
            },
            marked(0),
          ),
        );

        const { prompt } = yield* Schema.decodeUnknownEffect(Sent)(blank.body);

        yield* Effect.promise(() => h.app.dispatcher.runOnce());
        yield* notes({ sessionId: prompt.sessionId });

        const file = yield* launchPlan({ sessionId: prompt.sessionId, resolves: [prompt.id] });

        const sends = () =>
          Arr.filter(h.t3.read().calls, ({ tool: name }) => name === "t3_thread_send").length;

        h.t3.write((state) => {
          for (const thread of Rec.values(state.threads)) thread.status = "completed";
        });

        const review = yield* begun(file, "review-wake-1");

        yield* uploadAll(review.id, "review-wake-1");
        yield* Effect.promise(() => h.app.dispatcher.runOnce());
        assert.equal(sends(), 0, "an unfinished review wakes nobody");

        const answers = yield* Effect.forEach([1, 2, 3], () => tablet().submit(review.id), {
          concurrency: "unbounded",
        });

        const submitted = yield* Effect.forEach(
          answers,
          (answer) => parsed(answer, SubmitAnswer),
          ONE,
        );

        assert.deepEqual(Arr.filter(submitted, ({ replayed }) => !replayed).length, 1);
        yield* Effect.promise(() => h.app.dispatcher.runOnce());
        yield* Effect.promise(() => h.app.dispatcher.runOnce());
        yield* tablet().submit(review.id);
        yield* Effect.promise(() => h.app.dispatcher.runOnce());
        assert.equal(sends(), 1);
      }),
    ));

  it("survives an interrupted upload, a restart and every request repeated, without duplicates", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan();
        const body = announcement(file, "review-retry", MARKED);

        const started = yield* Effect.forEach([1, 2, 3], () => tablet().begin(body), {
          concurrency: "unbounded",
        });

        const reviews = yield* Effect.forEach(
          started,
          (answer) => parsed(answer, ReviewAnswer),
          ONE,
        );

        const id = reviews[0]?.review.id ?? "";

        assert.deepEqual(Arr.sort(statuses(started), Order.Number), [200, 200, 201]);
        assert.equal(Arr.dedupe(Arr.map(reviews, ({ review }) => review.id)).length, 1);

        const page = uploadOf("review-retry", 1);

        const twice = yield* Effect.forEach([1, 2], () => tablet().upload(id, 1, page), {
          concurrency: "unbounded",
        });

        assert.deepEqual(Arr.sort(statuses(twice), Order.Number), [200, 202]);
        yield* Effect.promise(() => h.restart());

        const reordered = { ...body, pages: Arr.reverse(body.pages) };
        const again = yield* tablet().begin(reordered);
        const resumed = yield* parsed(again, ReviewAnswer);

        assert.equal(again.status, 200);
        assert.deepEqual(
          [resumed.review.id, resumed.review.received, resumed.review.missing],
          [id, [1], [5, 10]],
        );

        const rest = yield* uploadAll(id, "review-retry");

        assert.deepEqual(statuses(rest), [200, 202, 202]);

        const first = yield* Effect.flatMap(tablet().submit(id), (answer) =>
          parsed(answer, SubmitAnswer),
        );

        yield* Effect.promise(() => h.restart());

        const replay = yield* Effect.flatMap(tablet().submit(id), (answer) =>
          parsed(answer, SubmitAnswer),
        );

        assert.equal(replay.replayed, true);
        assert.deepEqual(settled(replay.review), settled(first.review), "the same prompts");

        const late = yield* uploadAll(id, "review-retry");

        const begunAgain = yield* tablet().begin(body);
        const after = yield* parsed(begunAgain, ReviewAnswer);

        assert.deepEqual(statuses(late), [200, 200, 200]);
        assert.equal(begunAgain.status, 200);
        assert.deepEqual(settled(after.review), settled(first.review));
        assert.deepEqual([count("reviews"), count("prompts"), count("review_pages")], [1, 3, 0]);
        assert.equal(eventsNamed("annotation.created").length, 1);

        const images = h.app.db.all(
          "SELECT id FROM blobs WHERE id NOT IN (SELECT blob_id FROM renders)",
        );

        assert.equal(images.length, 3, "one image per page");

        const read = yield* notes();

        assert.equal(read.annotations.length, 3);
      }),
    ));

  it("refuses what does not fit, with the codes of the contract, and keeps what was right", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan();
        const good = announcement(file, "review-errors", MARKED);

        const refusal = <E, R>(answer: Effect.Effect<Answer, E, R>) =>
          Effect.map(Effect.flatMap(answer, refused), ({ code, status }) => `${status} ${code}`);

        const begin = (change: Readonly<Record<string, Schema.Json>>) =>
          refusal(tablet().begin({ ...good, ...change }));

        const bad = yield* Effect.all(
          [
            begin({ fileSha256: sha256("another file") }),
            begin({ documentId: "doc_unknown", fileSha256: file.sha256 }),
            begin({ revision: 2 }),
            begin({ pages: [] }),
            begin({ pages: [{ page: 12, clientId: "outside-page" }] }),
            begin({ pages: [{ page: 1, clientId: "short" }] }),
            begin({
              pages: [
                { page: 1, clientId: "same-page-1" },
                { page: 1, clientId: "same-page-2" },
              ],
            }),
            begin({
              pages: [
                { page: 1, clientId: "same-client" },
                { page: 2, clientId: "same-client" },
              ],
            }),
            begin({ unreadable: [{ page: 1, reason: "unsupported_element" }] }),
            begin({ unreadable: [{ page: 3, reason: "Not A Code" }] }),
          ],
          ONE,
        );

        assert.deepEqual(bad, [
          "409 review_file_unknown",
          "404 not_found",
          "404 not_found",
          "422 invalid_review",
          "422 invalid_review",
          "422 invalid_review",
          "422 invalid_review",
          "422 invalid_review",
          "422 invalid_review",
          "422 invalid_review",
        ]);
        assert.equal(count("reviews"), 0);

        const review = yield* begun(file, "review-errors");

        yield* tablet().upload(review.id, 1, uploadOf("review-errors", 1));

        const incomplete = yield* Effect.flatMap(tablet().submit(review.id), refused);

        assert.deepEqual(incomplete, { status: 409, code: "review_incomplete", missing: [5, 10] });

        const upload = (page: number, change: Partial<PageUpload>) =>
          refusal(
            tablet().upload(review.id, page, { ...uploadOf("review-errors", page), ...change }),
          );

        const wrong = yield* Effect.all(
          [
            begin({ pages: [{ page: 1, clientId: "other-pages" }] }),
            upload(1, { image: marked(9) }),
            upload(1, { ink: inkOf(9) }),
            upload(5, { clientId: "review-errors-p10" }),
            upload(5, { clientId: "!" }),
            upload(5, { image: new TextEncoder().encode("not a PNG") }),
            upload(5, { ink: "{" }),
            upload(2, {}),
            refusal(tablet().upload("rvw_unknown", 1, uploadOf("review-errors", 1))),
          ],
          ONE,
        );

        assert.deepEqual(wrong, [
          "409 idempotency_conflict",
          "409 idempotency_conflict",
          "409 idempotency_conflict",
          "422 invalid_review",
          "422 invalid_review",
          "415 unsupported_image",
          "400 invalid_json",
          "422 invalid_review",
          "404 not_found",
        ]);

        const rest = yield* uploadAll(review.id, "review-errors");
        const submitted = yield* tablet().submit(review.id);

        assert.deepEqual(statuses(rest), [200, 202, 202], "page 1 is still the right one");
        assert.equal(submitted.status, 200);

        const closed = yield* Effect.all(
          [
            upload(2, {}),
            upload(1, { image: marked(9) }),
            refusal(
              tablet().begin({
                ...announcement(file, "review-taken-1", []),
                pages: [{ page: 4, clientId: "review-errors-p1" }],
              }),
            ),
          ],
          ONE,
        );

        assert.deepEqual(closed, [
          "409 review_submitted",
          "409 idempotency_conflict",
          "409 idempotency_conflict",
        ]);
        assert.equal(count("prompts"), 3);
      }),
    ));

  it("belongs to its device: another one gets 404, a revoked one 401", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan();
        const review = yield* begun(file, "review-device");
        const { code } = h.app.store.createPairingCode();
        const other = h.app.store.redeemPairingCode(code, "Other tablet");

        const everyRoute = (token: string) => {
          const routes = tablet(token);

          return Effect.all(
            [
              routes.get(review.id),
              routes.upload(review.id, 1, uploadOf("review-device", 1)),
              routes.submit(review.id),
            ],
            ONE,
          ).pipe(Effect.map(statuses));
        };

        const foreign = yield* everyRoute(other.token);

        const listed = yield* Effect.flatMap(tablet(other.token).list(file.documentId), (answer) =>
          parsed(answer, ReviewsAnswer),
        );

        assert.deepEqual(foreign, [404, 404, 404]);
        assert.deepEqual(listed.reviews, []);

        const agents = yield* everyRoute(h.agentToken);

        assert.deepEqual(agents, [401, 401, 401], "an agent token opens no device route");

        h.app.store.revokeCredential(h.app.store.authenticate(h.deviceToken, "device") ?? "none");

        const revoked = yield* everyRoute(h.deviceToken);

        assert.deepEqual(revoked, [401, 401, 401]);
        assert.equal(count("review_pages"), 0);
      }),
    ));

  it("takes a review of an older revision, and gives the new one a file of its own", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan();

        yield* called(
          "manual_update",
          {
            documentId: file.documentId,
            baseRevision: 1,
            sections: Arr.take(LONG_PLAN.sections, 11),
          },
          Published,
        );

        const { replayed, review } = yield* reviewed(file, "review-stale");

        assert.equal(replayed, false);
        assert.deepEqual(
          Arr.map(review.prompts, ({ revision }) => revision),
          [1, 1, 1],
        );

        const latest = yield* fileOf(file.documentId);
        const old = yield* fileOf(file.documentId, 1);

        assert.deepEqual([latest.revision, latest.pageCount], [2, 11]);
        assert.notEqual(latest.sha256, file.sha256);
        assert.deepEqual(old, { ...file, latestRevision: 2 });

        const mixed = yield* Effect.flatMap(
          tablet().begin({ ...announcement(file, "review-mixed", MARKED), revision: 2 }),
          refused,
        );

        assert.equal(mixed.code, "review_file_unknown");

        const answer = yield* Effect.promise(() => tool(h, "manual_annotations", {}));
        const stale = yield* Schema.decodeUnknownEffect(Stale)(answer.data);

        assert.deepEqual(
          Arr.map(stale.annotations, ({ target }) => target.stale),
          [true, true, true],
        );
      }),
    ));

  it("expires after 7 days untouched, drops its pages, and can be begun again", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan();
        const review = yield* begun(file, "review-expiry");

        yield* tablet().upload(review.id, 1, uploadOf("review-expiry", 1));

        const images = count("blobs");

        const age = (ms: number) =>
          h.app.db.run("UPDATE reviews SET updated_at = updated_at - ?", ms);

        const state = Effect.flatMap(tablet().get(review.id), (answer) =>
          parsed(answer, ReviewAnswer),
        ).pipe(Effect.map(({ review: found }) => [found.state, found.received, found.missing]));

        age(7 * DAY - 60_000);

        const young = yield* state;

        assert.deepEqual(young, ["uploading", [1], [5, 10]]);
        age(60_000);

        const old = yield* state;

        assert.deepEqual(old, ["expired", [], MARKED]);
        assert.deepEqual([count("review_pages"), count("blobs")], [0, images - 1]);

        const refusals = yield* Effect.forEach(
          [tablet().submit(review.id), tablet().upload(review.id, 1, uploadOf("review-expiry", 1))],
          (answer) => Effect.flatMap(answer, refused),
          ONE,
        );

        assert.deepEqual(
          refusals,
          Arr.makeBy(2, () => ({ status: 409, code: "review_incomplete", missing: MARKED })),
        );

        const reopened = yield* begun(file, "review-expiry");

        assert.deepEqual(
          [reopened.id, reopened.state, reopened.missing],
          [review.id, "uploading", MARKED],
        );

        const uploads = yield* uploadAll(review.id, "review-expiry");
        const submitted = yield* tablet().submit(review.id);

        assert.deepEqual(statuses([...uploads, submitted]), [202, 202, 202, 200]);
        age(30 * DAY);

        const kept = yield* Effect.flatMap(tablet().get(review.id), (answer) =>
          parsed(answer, ReviewAnswer),
        );

        assert.deepEqual([kept.review.state, kept.review.prompts.length], ["submitted", 3]);
      }),
    ));

  it("tells the agent to read on when one answer does not hold the review", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan();
        const every = Arr.makeBy(12, (page) => page);
        const { review } = yield* reviewed(file, "review-long", every);
        const answer = yield* Effect.promise(() => tool(h, "manual_annotations", { limit: 5 }));
        const part = yield* Schema.decodeUnknownEffect(ReviewedNotes)(answer.data);
        const pagesIn = Arr.map((note: (typeof part.annotations)[number]) => note.review?.page);
        const [summary] = part.reviews;

        assert.deepEqual(pagesIn(part.annotations), [0, 1, 2, 3, 4]);
        assert.deepEqual([summary?.returned, summary?.unread, part.remaining], [5, 7, 7]);
        assert.equal(summary?.annotationIds.length, 12);
        assert.ok(
          Arr.some(answer.result.content, (item: { type: string; text?: string }) =>
            Str.includes(`Review ${review.id} is not complete: 7 of its 12 pages`)(item.text ?? ""),
          ),
        );

        const revise = {
          documentId: file.documentId,
          baseRevision: 1,
          sections: LONG_PLAN.sections,
          resolves: [review.id],
        };

        const early = yield* called("manual_update", revise, ToolError);

        assert.equal(early.error, "review_unread");

        const rest = yield* notes();

        assert.deepEqual(pagesIn(rest.annotations), [5, 6, 7, 8, 9, 10, 11]);
        assert.deepEqual([rest.reviews[0]?.returned, rest.reviews[0]?.unread], [7, 0]);

        const updated = yield* called("manual_update", revise, Published);

        assert.equal(updated.revision, 2);
      }),
    ));

  it("lists a document's reviews newest first, 20 at most", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan();

        yield* Effect.forEach(
          Arr.makeBy(22, (index) => `review-list-${index}`),
          (clientId) => begun(file, clientId, [1]),
          ONE,
        );

        const { reviews } = yield* Effect.flatMap(tablet().list(file.documentId), (answer) =>
          parsed(answer, ReviewsAnswer),
        );

        assert.deepEqual(
          Arr.map(reviews, ({ clientId }) => clientId),
          Arr.makeBy(20, (index) => `review-list-${21 - index}`),
        );

        const none = yield* Effect.flatMap(tablet().list("doc_other"), (answer) =>
          parsed(answer, ReviewsAnswer),
        );

        assert.deepEqual(none.reviews, []);
      }),
    ));

  it("is idempotent on identical manual_update replay and refuses re-resolving a review in another revision", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan();
        const { review } = yield* reviewed(file, "review-replay-update", [1, 5]);

        yield* notes();

        const revisedSections = Arr.map(LONG_PLAN.sections, (section, index) =>
          index === 1 ? { ...section, body: `${section.body}\n\nUpdated from review.` } : section,
        );

        const updateArgs = {
          documentId: file.documentId,
          baseRevision: 1,
          sections: revisedSections,
          resolves: [review.id],
          note: "Address review",
        };

        const first = yield* called("manual_update", updateArgs, Updated);

        assert.deepEqual([first.revision, first.merged], [2, false]);

        const replayed = yield* called("manual_update", updateArgs, Updated);

        assert.deepEqual([replayed.revision, replayed.merged], [2, false]);

        const afterReplay = yield* Effect.flatMap(tablet().get(review.id), (answer) =>
          parsed(answer, ReviewAnswer),
        );

        assert.equal(afterReplay.review.resolvedRevision, 2);

        const docAfterReplay = yield* Effect.promise(() =>
          deviceGet(h, `/v1/device/documents/${file.documentId}`),
        );

        assert.equal(docAfterReplay.body.document.revisions.length, 2);

        const differentFromBase2 = yield* called(
          "manual_update",
          {
            documentId: file.documentId,
            baseRevision: 2,
            sections: Arr.map(revisedSections, (section, index) =>
              index === 5 ? { ...section, body: `${section.body}\n\nAnother edit.` } : section,
            ),
            resolves: [review.id],
            note: "Second revision trying to re-resolve",
          },
          ToolError,
        );

        assert.equal(differentFromBase2.error, "review_already_resolved");

        const differentFromBase1 = yield* called(
          "manual_update",
          {
            ...updateArgs,
            note: "Different note",
          },
          ToolError,
        );

        assert.equal(differentFromBase1.error, "review_already_resolved");

        const afterRefusal = yield* Effect.flatMap(tablet().get(review.id), (answer) =>
          parsed(answer, ReviewAnswer),
        );

        assert.equal(afterRefusal.review.resolvedRevision, 2);

        const docAfterRefusal = yield* Effect.promise(() =>
          deviceGet(h, `/v1/device/documents/${file.documentId}`),
        );

        assert.equal(docAfterRefusal.body.document.revisions.length, 2);
      }),
    ));

  it("refuses resolving a review while updating or publishing another document in the same session", () =>
    run(
      Effect.gen(function* () {
        const fileA = yield* launchPlan();

        const docB = yield* called(
          "manual_publish",
          {
            sessionId: fileA.sessionId,
            title: "Second document",
            sections: [{ id: "intro", title: "Intro", body: "Body of B." }],
          },
          Published,
        );

        const { review: reviewA } = yield* reviewed(fileA, "review-cross-doc", [1, 5]);

        yield* notes();

        const wrongDocUpdate = yield* called(
          "manual_update",
          {
            documentId: docB.documentId,
            baseRevision: 1,
            sections: [{ id: "intro", title: "Intro", body: "Updated B." }],
            resolves: [reviewA.id],
          },
          ToolError,
        );

        assert.equal(wrongDocUpdate.error, "invalid_resolves");

        const wrongDocPublish = yield* called(
          "manual_publish",
          {
            sessionId: fileA.sessionId,
            title: "Third document",
            sections: [{ id: "only", title: "Only", body: "Body of C." }],
            resolves: [reviewA.id],
          },
          ToolError,
        );

        assert.equal(wrongDocPublish.error, "invalid_resolves");

        const docBAfter = yield* Effect.promise(() =>
          deviceGet(h, `/v1/device/documents/${docB.documentId}`),
        );

        assert.equal(docBAfter.body.document.revisions.length, 1);

        const reviewStillOpen = yield* Effect.flatMap(tablet().get(reviewA.id), (answer) =>
          parsed(answer, ReviewAnswer),
        );

        assert.equal(reviewStillOpen.review.resolvedRevision, null);

        const ownDocUpdate = yield* called(
          "manual_update",
          {
            documentId: fileA.documentId,
            baseRevision: 1,
            sections: LONG_PLAN.sections,
            resolves: [reviewA.id],
          },
          Updated,
        );

        assert.equal(ownDocUpdate.revision, 2);

        const reviewResolved = yield* Effect.flatMap(tablet().get(reviewA.id), (answer) =>
          parsed(answer, ReviewAnswer),
        );

        assert.equal(reviewResolved.review.resolvedRevision, 2);
      }),
    ));

  it("applies review rules when plain annotation ids of a review are passed in resolves", () =>
    run(
      Effect.gen(function* () {
        const file = yield* launchPlan();

        const docB = yield* called(
          "manual_publish",
          {
            sessionId: file.sessionId,
            title: "Other document",
            sections: [{ id: "other", title: "Other", body: "Other body." }],
          },
          Published,
        );

        const { review } = yield* reviewed(file, "review-plain-ids", [1, 5]);
        const ids = Arr.map(review.prompts, ({ id }) => id);
        const [firstId = "", secondId = ""] = ids;

        const firstRead = yield* notes({ limit: 1 });

        assert.deepEqual([firstRead.annotations.length, firstRead.reviews[0]?.unread], [1, 1]);

        const bypassAll = yield* called(
          "manual_update",
          {
            documentId: file.documentId,
            baseRevision: 1,
            sections: LONG_PLAN.sections,
            resolves: ids,
          },
          ToolError,
        );

        assert.equal(bypassAll.error, "review_unread");

        const bypassOne = yield* called(
          "manual_update",
          {
            documentId: file.documentId,
            baseRevision: 1,
            sections: LONG_PLAN.sections,
            resolves: [firstId],
          },
          ToolError,
        );

        assert.equal(bypassOne.error, "review_unread");

        const plainSent = yield* Effect.promise(() =>
          sendPrompt(
            h,
            {
              clientId: "plain-note-0001",
              kind: "page",
              target: {
                pageKey: "pk_plain_1",
                documentId: docB.documentId,
                revision: 1,
                sectionId: "other",
              },
              page: { fileKind: "DOC", page: 0 },
            },
            marked(0),
          ),
        );

        const plainPrompt = yield* Schema.decodeUnknownEffect(Sent)(plainSent.body);

        const plainResolved = yield* called(
          "manual_update",
          {
            documentId: docB.documentId,
            baseRevision: 1,
            sections: [{ id: "other", title: "Other", body: "Plain note addressed." }],
            resolves: [plainPrompt.prompt.id],
          },
          Updated,
        );

        assert.equal(plainResolved.revision, 2);

        const secondRead = yield* notes({ documentId: file.documentId });

        assert.deepEqual([secondRead.annotations.length, secondRead.reviews[0]?.unread], [1, 0]);

        const crossDocByAnn = yield* called(
          "manual_update",
          {
            documentId: docB.documentId,
            baseRevision: 2,
            sections: [{ id: "other", title: "Other", body: "Cross doc attempt." }],
            resolves: [firstId],
          },
          ToolError,
        );

        assert.equal(crossDocByAnn.error, "invalid_resolves");

        const revisedSections = Arr.map(LONG_PLAN.sections, (section, index) =>
          index === 1
            ? { ...section, body: `${section.body}\n\nResolved via one ann id.` }
            : section,
        );

        const resolveOneArgs = {
          documentId: file.documentId,
          baseRevision: 1,
          sections: revisedSections,
          resolves: [firstId],
          note: "Resolve via first annotation id",
        };

        const resolvedWhole = yield* called("manual_update", resolveOneArgs, Updated);

        assert.deepEqual([resolvedWhole.revision, resolvedWhole.merged], [2, false]);

        const replayedWhole = yield* called("manual_update", resolveOneArgs, Updated);

        assert.deepEqual([replayedWhole.revision, replayedWhole.merged], [2, false]);

        const done = yield* Effect.flatMap(tablet().get(review.id), (answer) =>
          parsed(answer, ReviewAnswer),
        );

        assert.equal(done.review.resolvedRevision, 2);
        assert.deepEqual(
          Arr.map(done.review.prompts, ({ resolvedRevision, status }) => [
            status,
            resolvedRevision,
          ]),
          [
            ["resolved", 2],
            ["resolved", 2],
          ],
        );

        const reResolveBySecond = yield* called(
          "manual_update",
          {
            documentId: file.documentId,
            baseRevision: 2,
            sections: LONG_PLAN.sections,
            resolves: [secondId],
          },
          ToolError,
        );

        assert.equal(reResolveBySecond.error, "review_already_resolved");
      }),
    ));

  it("documents every error code raised in src/core/reviews.ts in docs/PROTOCOL.md", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;

      const reviewsSource = yield* fs.readFileString(
        `${import.meta.dirname}/../src/core/reviews.ts`,
      );

      const protocolDoc = yield* fs.readFileString(`${import.meta.dirname}/../docs/PROTOCOL.md`);
      const errorsSectionStart = Str.indexOf("## 8. Errors")(protocolDoc);

      assert.equal(
        Option.isSome(errorsSectionStart),
        true,
        "docs/PROTOCOL.md must contain a '## 8. Errors' section",
      );

      const errorsSection = Str.slice(Option.getOrElse(errorsSectionStart, () => 0))(protocolDoc);
      const codes = new Set<string>();

      for (const match of Str.matchAll(
        /\b(?:unprocessable|conflict|forbidden)\(\s*"([a-z0-9_]+)"/gu,
      )(reviewsSource)) {
        const code = match[1];

        if (code !== undefined) codes.add(code);
      }

      for (const match of Str.matchAll(/\bcode:\s*"([a-z0-9_]+)"/gu)(reviewsSource)) {
        const code = match[1];

        if (code !== undefined) codes.add(code);
      }

      if (/\bnotFound\(/u.test(reviewsSource)) codes.add("not_found");

      assert.ok(codes.size > 0, "expected to extract error codes from src/core/reviews.ts");

      const missing = Arr.filter(
        Arr.fromIterable(codes),
        (code) => !Str.includes(`\`${code}\``)(errorsSection),
      );

      assert.deepEqual(
        missing,
        [],
        `error codes raised in src/core/reviews.ts missing from docs/PROTOCOL.md ## 8. Errors: ${Arr.join(missing, ", ")}`,
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise));
});
