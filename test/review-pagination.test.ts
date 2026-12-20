import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, FileSystem, Layer, Option, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient } from "effect/http";
import * as Str from "effect/String";
import { ManualApi } from "../src/api/handler.ts";
import { ServiceLayer } from "../src/api/layer.ts";
import { Blobs, stagedBlob, stagedBlobWithId } from "../src/core/blobs.ts";
import { ManualConfig } from "../src/core/config.ts";
import { Repository } from "../src/core/store.ts";
import { nodeDatabaseLayer } from "./fixtures/sqlite.ts";
import { FileLinkRouter } from "../src/files/links.ts";
import { NodeRequests, nodeServer } from "./fixtures/node/http.ts";
import { WebhookEvents } from "../src/mcp/events.ts";
import { SetupEnvironment } from "../src/onboarding/mcp.ts";
import { resvgRasterizerLayer } from "./fixtures/node/resvg.ts";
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
import { startHarness } from "./helpers.ts";

/**
 * S1 (R2-06): real MCP client pagination of reviews over 50 pages and reviews whose images exceed
 * one response's byte budget, including recovery after losing a `pending` response.
 */

const ONE = { concurrency: 1 } as const;

const Published = Schema.Struct({
  sessionId: Schema.String,
  documentId: Schema.String,
  revision: Schema.Int,
});

const PaginatedNotes = Schema.Struct({
  annotations: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      review: Schema.optional(Schema.Struct({ id: Schema.String, page: Schema.Int })),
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
      unreadable: Schema.Array(Schema.Struct({ page: Schema.Int, reason: Schema.String })),
    }),
  ),
  remaining: Schema.Int,
  next: Schema.optional(Schema.String),
});

const ToolError = Schema.Struct({ error: Schema.String, message: Schema.String });

const TextItem = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });

const marked = (page: number) => {
  const canvas = new Canvas(351, 468);

  canvas.line(20, 20 + (page % 30) * 10, 300, 60 + (page % 30) * 10, 2);

  return canvas.png();
};

const connectMcp = (url: string, agentToken: string) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const client = new Client({ name: "s1-pagination-test", version: "1.0.0" });

      yield* Effect.promise(() =>
        client.connect(
          new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
            requestInit: { headers: { authorization: `Bearer ${agentToken}` } },
          }),
        ),
      );

      return client;
    }),
    (client) => Effect.promise(() => client.close()),
  );

const callMcp = (client: Client, name: string, args: Readonly<Record<string, Schema.Json>>) =>
  Effect.promise(() => client.callTool({ name, arguments: { ...args } })).pipe(
    Effect.map((result) => {
      const content = Arr.isArray(result.content) ? result.content : [];

      const texts = Arr.filterMap(content, (item) =>
        Option.match(Schema.decodeUnknownOption(TextItem)(item), {
          onNone: () => Result.failVoid,
          onSome: ({ text }) => Result.succeed(text),
        }),
      );

      const firstText = Arr.get(texts, 0).pipe(Option.getOrElse(() => "{}"));
      const warnings = Arr.drop(texts, 1);

      return {
        isError: result.isError === true,
        texts,
        warnings,
        data: Schema.decodeOption(Schema.fromJsonString(Schema.Json))(firstText).pipe(
          Option.getOrElse(() => null),
        ),
      };
    }),
  );

const decodeNotes = (data: Schema.Json) =>
  Schema.decodeUnknownEffect(PaginatedNotes, { onExcessProperty: "ignore" })(data);

/** Manual over HTTP with these blobs, and otherwise as the test harness has it. */
const servicesWith = (blobs: Layer.Layer<Blobs>) => {
  const database = Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "manual-s1-bytes-" });

      return nodeDatabaseLayer(dir);
    }),
  );

  const platform = Layer.mergeAll(
    database,
    Layer.succeed(ManualConfig, {
      publicBaseUrl: Option.none(),
      projects: [{ key: "locus", label: "Locus" }],
    }),
    FileLinkRouter.localLayer,
    SetupEnvironment.localLayer({ publicBaseUrl: Option.none(), pluginUrl: Option.none() }),
    WebhookEvents.disabledLayer,
    blobs,
    resvgRasterizerLayer({ fontFile: Option.none(), fontFamily: "Menlo" }),
  ).pipe(Layer.provide(NodeServices.layer));

  return NodeRequests.layer.pipe(
    Layer.provideMerge(ManualApi.layer),
    Layer.provideMerge(ServiceLayer),
    Layer.provideMerge(platform),
  );
};

/** Listens on a free port and pairs a tablet and an agent: the server's url and their tokens. */
const served = Effect.gen(function* () {
  const { listener } = yield* NodeRequests;
  const store = yield* Repository;

  const port = yield* Effect.acquireRelease(
    Effect.callback<{ readonly server: ReturnType<typeof nodeServer>; readonly port: number }>(
      (resume) => {
        const server = nodeServer(listener);

        server.listen(0, "127.0.0.1", () => {
          const boundPort = Schema.decodeUnknownOption(Schema.Struct({ port: Schema.Int }))(
            server.address(),
          ).pipe(
            Option.map(({ port }) => port),
            Option.getOrElse(() => 0),
          );

          resume(Effect.succeed({ server, port: boundPort }));
        });
      },
    ),
    ({ server }) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
      }),
  ).pipe(Effect.map((opened) => opened.port));

  const { code } = store.createPairingCode();
  const device = store.redeemPairingCode(code, "Nomad");
  const agent = store.createAgentToken("Agent");
  const url = `http://127.0.0.1:${port}`;

  return { url, device, agent };
});

describe("S1: manual_annotations reviewId, after, next and incomplete-review warnings", () => {
  it("recovers every page of a 52-page review after losing a pending response, and validates filter ids", () =>
    Effect.gen(function* () {
      const h = yield* Effect.acquireRelease(
        Effect.promise(() => startHarness()),
        (started) => Effect.promise(() => started.close()),
      );

      const client = yield* connectMcp(h.url, h.agentToken);
      const tablet = reviewRoutes(overHttp(h.url, h.deviceToken));
      const TOTAL_PAGES = 52;

      const publishedRaw = yield* callMcp(client, "manual_publish", {
        projectKey: "locus",
        title: "Fifty-Two Page Plan",
        sections: Arr.makeBy(TOTAL_PAGES, (index) => ({
          id: `sec-${index}`,
          title: `Section ${index}`,
          body: `Short body for section ${index}.`,
        })),
      });

      const docA = yield* Schema.decodeUnknownEffect(Published, { onExcessProperty: "ignore" })(
        publishedRaw.data,
      );

      const docBRaw = yield* callMcp(client, "manual_publish", {
        sessionId: docA.sessionId,
        title: "Sibling Document",
        sections: [{ id: "only", title: "Only", body: "Sibling." }],
      });

      const docB = yield* Schema.decodeUnknownEffect(Published, { onExcessProperty: "ignore" })(
        docBRaw.data,
      );

      const otherSessionRaw = yield* callMcp(client, "manual_publish", {
        projectKey: "locus",
        title: "Other Session Document",
        sections: [{ id: "other", title: "Other", body: "Other session." }],
      });

      const otherSessionDoc = yield* Schema.decodeUnknownEffect(Published, {
        onExcessProperty: "ignore",
      })(otherSessionRaw.data);

      const file = yield* Effect.flatMap(tablet.file(docA.documentId, "latest"), (answer) =>
        parsed(answer, FileAnswer),
      ).pipe(Effect.map(({ reviewFile }) => reviewFile));

      assert.equal(file.pageCount, TOTAL_PAGES);

      const allPages = Arr.makeBy(TOTAL_PAGES, (page) => page);

      const begun = yield* Effect.flatMap(
        tablet.begin(announcement(file, "review-52-pages", allPages)),
        (answer) => parsed(answer, ReviewAnswer),
      );

      yield* Effect.forEach(
        allPages,
        (page) =>
          tablet.upload(begun.review.id, page, {
            clientId: `review-52-pages-p${page}`,
            image: marked(page),
          }),
        ONE,
      );

      const submitted = yield* Effect.flatMap(tablet.submit(begun.review.id), (answer) =>
        parsed(answer, SubmitAnswer),
      );

      // Unsubmitted review must stay invisible to reviewId filter.
      const uploading = yield* Effect.flatMap(
        tablet.begin(announcement(file, "review-52-uploading", [0])),
        (answer) => parsed(answer, ReviewAnswer),
      );

      // 1. First pending read returns pages 0..49; no `next` for status 'pending'.
      const pending1 = yield* callMcp(client, "manual_annotations", {
        status: "pending",
        limit: 50,
        includeImages: false,
      });

      const p1 = yield* decodeNotes(pending1.data);

      assert.equal(p1.annotations.length, 50);
      assert.equal(p1.remaining, 2);
      assert.equal(p1.next, undefined, "pending must not emit next");
      assert.ok(
        Arr.some(
          pending1.warnings,
          (text) =>
            Str.includes(submitted.review.id)(text) &&
            Str.includes("50")(text) &&
            Str.includes("51")(text) &&
            Str.includes("manual_annotations")(text),
        ),
        `pending warning should name missing pages 50 and 51: ${Arr.join(pending1.warnings, "\n")}`,
      );

      // 2. Second pending read marks pages 50..51 seen, then simulate losing the response.
      yield* callMcp(client, "manual_annotations", {
        status: "pending",
        limit: 50,
        includeImages: false,
      });

      // Pending now returns nothing.
      const pendingEmpty = yield* callMcp(client, "manual_annotations", {
        status: "pending",
        includeImages: false,
      });

      const pEmpty = yield* decodeNotes(pendingEmpty.data);

      assert.equal(pEmpty.annotations.length, 0);

      // 3. Recover every page in order using reviewId + status:'unresolved' + after:next.
      const recoveredPages: Array<number> = [];
      let cursor: Option.Option<string> = Option.none();
      let slices = 0;

      for (;;) {
        const args: Record<string, Schema.Json> = Option.match(cursor, {
          onNone: () => ({
            reviewId: submitted.review.id,
            status: "unresolved",
            limit: 50,
            includeImages: false,
          }),
          onSome: (after) => ({
            reviewId: submitted.review.id,
            status: "unresolved",
            after,
            limit: 50,
            includeImages: false,
          }),
        });

        const raw = yield* callMcp(client, "manual_annotations", args);

        assert.equal(raw.isError, false);
        const page = yield* decodeNotes(raw.data);

        slices += 1;

        for (const note of page.annotations) {
          assert.equal(note.review?.id, submitted.review.id);
          recoveredPages.push(note.review?.page ?? -1);
        }

        if (slices === 1) {
          assert.equal(page.annotations.length, 50);
          assert.equal(page.remaining, 2);
          assert.equal(page.reviews[0]?.unread, 0);
          assert.ok(page.next !== undefined, "unresolved with remaining > 0 must include next");
          assert.ok(
            Arr.some(
              raw.warnings,
              (text) =>
                Str.includes(submitted.review.id)(text) &&
                Str.includes("50")(text) &&
                Str.includes("51")(text) &&
                Str.includes(page.next ?? "")(text),
            ),
            `unresolved warning must name missing pages and next cursor even when unread is 0: ${Arr.join(raw.warnings, "\n")}`,
          );
        } else {
          assert.equal(page.annotations.length, 2);
          assert.equal(page.remaining, 0);
          assert.equal(page.next, undefined);
          assert.ok(
            Arr.some(
              raw.warnings,
              (text) =>
                Str.includes(submitted.review.id)(text) && Str.includes("manual_annotations")(text),
            ),
            `final partial slice must warn that earlier pages are missing from this answer`,
          );
        }

        if (page.next === undefined) break;
        cursor = Option.some(page.next);
      }

      assert.equal(slices, 2);
      assert.deepEqual(recoveredPages, allPages, "every page must arrive in exact page order");

      // 4. `status: "all"` also paginates with `next`.
      const allFirst = yield* callMcp(client, "manual_annotations", {
        reviewId: submitted.review.id,
        status: "all",
        limit: 50,
        includeImages: false,
      });

      const a1 = yield* decodeNotes(allFirst.data);

      assert.equal(a1.annotations.length, 50);
      assert.equal(a1.remaining, 2);
      assert.ok(a1.next !== undefined);

      const allSecond = yield* callMcp(client, "manual_annotations", {
        reviewId: submitted.review.id,
        status: "all",
        after: a1.next,
        limit: 50,
        includeImages: false,
      });

      const a2 = yield* decodeNotes(allSecond.data);

      assert.deepEqual(
        Arr.map(a2.annotations, (note) => note.review?.page),
        [50, 51],
      );
      assert.equal(a2.next, undefined);

      // 5. Invalid reviewId and after filters must return clear errors.
      const firstAnnId = submitted.review.prompts[0]?.id ?? "";

      const badCalls = yield* Effect.forEach(
        [
          { reviewId: "rvw_does_not_exist" },
          { reviewId: uploading.review.id },
          { reviewId: submitted.review.id, documentId: docB.documentId },
          { reviewId: submitted.review.id, sessionId: otherSessionDoc.sessionId },
          { after: "ann_does_not_exist", status: "unresolved" },
          { after: firstAnnId, documentId: docB.documentId, status: "unresolved" },
          { after: firstAnnId, sessionId: otherSessionDoc.sessionId, status: "unresolved" },
        ],
        (args) => callMcp(client, "manual_annotations", args),
        ONE,
      );

      for (const bad of badCalls) {
        assert.equal(bad.isError, true);
        const err = yield* Schema.decodeUnknownEffect(ToolError)(bad.data);

        assert.ok(err.error.length > 0);
      }
    }).pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.runPromise));

  it("paginates a <50-page review whose images do not fit in one answer, recovering after a lost pending reply", () => {
    const TOTAL_PAGES = 5;
    const MAX_PER_ANSWER = 2;

    const boundedBlobs = Layer.succeed(Blobs, {
      stage: (image) => Effect.sync(() => stagedBlob(image, image.bytes)),
      stageWithId: (id, image) => Effect.sync(() => stagedBlobWithId(id, image, image.bytes)),
      missing: () => Effect.succeed([]),
      load: (blob) => Effect.succeedSome(blob.inline),
      storedSize: () => Option.none(),
      // Simulates the workerd ANSWER_BYTES cap: at most 2 page images fit per MCP answer.
      fitting: (answers) => Math.min(answers.length, MAX_PER_ANSWER),
      answerBytes: Option.none(),
      scheduleSweep: Effect.void,
    });

    const services = servicesWith(boundedBlobs);

    return Effect.gen(function* () {
      const { agent, device, url } = yield* served;

      const client = yield* connectMcp(url, agent.token);
      const tablet = reviewRoutes(overHttp(url, device.token));

      const pubRaw = yield* callMcp(client, "manual_publish", {
        projectKey: "locus",
        title: "Five Large Pages",
        sections: Arr.makeBy(TOTAL_PAGES, (index) => ({
          id: `sec-${index}`,
          title: `Section ${index}`,
          body: `Body ${index}.`,
        })),
      });

      const doc = yield* Schema.decodeUnknownEffect(Published, { onExcessProperty: "ignore" })(
        pubRaw.data,
      );

      const file = yield* Effect.flatMap(tablet.file(doc.documentId, "latest"), (answer) =>
        parsed(answer, FileAnswer),
      ).pipe(Effect.map(({ reviewFile }) => reviewFile));

      const pages = Arr.makeBy(TOTAL_PAGES, (page) => page);

      const begun = yield* Effect.flatMap(
        tablet.begin(announcement(file, "review-5-large", pages)),
        (answer) => parsed(answer, ReviewAnswer),
      );

      yield* Effect.forEach(
        pages,
        (page) =>
          tablet.upload(begun.review.id, page, {
            clientId: `review-5-large-p${page}`,
            image: marked(page),
          }),
        ONE,
      );

      const submitted = yield* Effect.flatMap(tablet.submit(begun.review.id), (answer) =>
        parsed(answer, SubmitAnswer),
      );

      // Pending 1 -> pages 0, 1 (seen).
      const p1Raw = yield* callMcp(client, "manual_annotations", { status: "pending" });
      const p1 = yield* decodeNotes(p1Raw.data);

      assert.deepEqual(
        Arr.map(p1.annotations, (note) => note.review?.page),
        [0, 1],
      );
      assert.equal(p1.remaining, 3);
      assert.equal(p1.next, undefined);

      // Pending 2 -> pages 2, 3 (marked seen, response LOST!).
      yield* callMcp(client, "manual_annotations", { status: "pending" });

      // Pending 3 -> page 4 (seen).
      const p3Raw = yield* callMcp(client, "manual_annotations", { status: "pending" });
      const p3 = yield* decodeNotes(p3Raw.data);

      assert.deepEqual(
        Arr.map(p3.annotations, (note) => note.review?.page),
        [4],
      );
      assert.equal(p3.reviews[0]?.unread, 0);
      assert.ok(
        Arr.some(
          p3Raw.warnings,
          (text) =>
            Str.includes(submitted.review.id)(text) &&
            Str.includes("0")(text) &&
            Str.includes("2")(text) &&
            Str.includes("3")(text),
        ),
        "must warn that pages 0..3 are missing from this answer even when unread is 0",
      );

      // Recover all 5 pages in order with reviewId + status:'unresolved' + after:next.
      const recovered: Array<number> = [];
      let cursor: Option.Option<string> = Option.none();
      let calls = 0;

      for (;;) {
        const args: Record<string, Schema.Json> = Option.match(cursor, {
          onNone: () => ({ reviewId: submitted.review.id, status: "unresolved" }),
          onSome: (after) => ({ reviewId: submitted.review.id, status: "unresolved", after }),
        });

        const raw = yield* callMcp(client, "manual_annotations", args);
        const page = yield* decodeNotes(raw.data);

        calls += 1;

        for (const note of page.annotations) recovered.push(note.review?.page ?? -1);

        if (page.remaining > 0) {
          assert.ok(page.next !== undefined);
          assert.ok(
            Arr.some(
              raw.warnings,
              (text) =>
                Str.includes(submitted.review.id)(text) && Str.includes(page.next ?? "")(text),
            ),
            "incomplete answer must name the follow-up cursor",
          );
        } else {
          assert.equal(page.next, undefined);
        }

        if (page.next === undefined) break;
        cursor = Option.some(page.next);
      }

      assert.equal(calls, 3);
      assert.deepEqual(recovered, [0, 1, 2, 3, 4]);
    }).pipe(Effect.scoped, Effect.provide([services, FetchHttpClient.layer]), Effect.runPromise);
  });

  it("budgets an answer by its images as sent, ink drawn, and leaves the notes that do not fit unread", () => {
    // Every note fits by its stored size; the images as sent, with ink drawn, fit one at a time.
    const budgeted = Layer.succeed(Blobs, {
      stage: (image) => Effect.sync(() => stagedBlob(image, image.bytes)),
      stageWithId: (id, image) => Effect.sync(() => stagedBlobWithId(id, image, image.bytes)),
      missing: () => Effect.succeed([]),
      load: (blob) => Effect.succeedSome(blob.inline),
      storedSize: () => Option.none(),
      fitting: Arr.length,
      answerBytes: Option.some(1),
      scheduleSweep: Effect.void,
    });

    return Effect.gen(function* () {
      const { agent, device, url } = yield* served;
      const client = yield* connectMcp(url, agent.token);
      const tablet = reviewRoutes(overHttp(url, device.token));

      const published = yield* callMcp(client, "manual_publish", {
        projectKey: "locus",
        title: "Three Inked Pages",
        sections: Arr.makeBy(3, (index) => ({
          id: `inked-${index}`,
          title: `Section ${index}`,
          body: `Body ${index}.`,
        })),
      });

      const doc = yield* Schema.decodeUnknownEffect(Published, { onExcessProperty: "ignore" })(
        published.data,
      );

      const file = yield* Effect.flatMap(tablet.file(doc.documentId, "latest"), (answer) =>
        parsed(answer, FileAnswer),
      ).pipe(Effect.map(({ reviewFile }) => reviewFile));

      const pages = [0, 1, 2];

      const begun = yield* Effect.flatMap(
        tablet.begin(announcement(file, "review-3-inked", pages)),
        (answer) => parsed(answer, ReviewAnswer),
      );

      yield* Effect.forEach(
        pages,
        (page) =>
          tablet.upload(begun.review.id, page, {
            clientId: `review-3-inked-p${page}`,
            image: marked(page),
            ink: `{"coordSpace":"android_px","strokes":[{"width":6,"segments":[[[40,${100 + page * 40}],[300,${100 + page * 40}]]]}]}`,
          }),
        ONE,
      );

      yield* tablet.submit(begun.review.id);

      const pending = callMcp(client, "manual_annotations", { status: "pending" }).pipe(
        Effect.flatMap(({ data }) => decodeNotes(data)),
        Effect.map((notes) => [
          Arr.map(notes.annotations, (note) => note.review?.page),
          notes.remaining,
        ]),
      );

      const answers = yield* Effect.forEach(pages, () => pending, ONE);

      assert.deepEqual(answers, [
        [[0], 2],
        [[1], 1],
        [[2], 0],
      ]);

      const history = yield* callMcp(client, "manual_annotations", {
        reviewId: begun.review.id,
        status: "all",
      }).pipe(Effect.flatMap(({ data }) => decodeNotes(data)));

      assert.equal(history.annotations.length, 1);
      assert.equal(history.remaining, 2);
      assert.equal(history.next, history.annotations[0]?.id);
    }).pipe(
      Effect.scoped,
      Effect.provide([servicesWith(budgeted), FetchHttpClient.layer]),
      Effect.runPromise,
    );
  });

  it("counts handwriting detail bytes toward answerBytes so extra detail images never overflow the budget", () => {
    // First measure exact bytes of 2 pages' context + detail images, then set answerBytes just
    // below (page0 context + page0 detail + page1 context + page1 detail) while above
    // (page0 context + page0 detail + page1 context): page 1 must be deferred to the next call.
    const measureAndBudget = (answerBytes: Option.Option<number>) =>
      Layer.succeed(Blobs, {
        stage: (image) => Effect.sync(() => stagedBlob(image, image.bytes)),
        stageWithId: (id, image) => Effect.sync(() => stagedBlobWithId(id, image, image.bytes)),
        missing: () => Effect.succeed([]),
        load: (blob) => Effect.succeedSome(blob.inline),
        storedSize: () => Option.none(),
        fitting: Arr.length,
        answerBytes,
        scheduleSweep: Effect.void,
      });

    const runScenario = (answerBytes: Option.Option<number>) =>
      Effect.gen(function* () {
        const { agent, device, url } = yield* served;
        const client = yield* connectMcp(url, agent.token);
        const tablet = reviewRoutes(overHttp(url, device.token));

        const published = yield* callMcp(client, "manual_publish", {
          projectKey: "locus",
          title: "Two Inked Pages",
          sections: [
            { id: "p0", title: "Page 0", body: "Body 0." },
            { id: "p1", title: "Page 1", body: "Body 1." },
          ],
        });

        const doc = yield* Schema.decodeUnknownEffect(Published, { onExcessProperty: "ignore" })(
          published.data,
        );

        const file = yield* Effect.flatMap(tablet.file(doc.documentId, "latest"), (answer) =>
          parsed(answer, FileAnswer),
        ).pipe(Effect.map(({ reviewFile }) => reviewFile));

        const begun = yield* Effect.flatMap(
          tablet.begin(announcement(file, "review-detail-budget", [0, 1])),
          (answer) => parsed(answer, ReviewAnswer),
        );

        yield* Effect.forEach(
          [0, 1],
          (page) =>
            tablet.upload(begun.review.id, page, {
              clientId: `review-detail-budget-p${page}`,
              image: marked(page),
              ink: `{"coordSpace":"android_px","strokes":[{"width":12,"segments":[[[40,${80 + page * 120}],[280,${140 + page * 120}]]]}]}`,
            }),
          ONE,
        );

        yield* tablet.submit(begun.review.id);

        const raw = yield* Effect.promise(() =>
          client.callTool({ name: "manual_annotations", arguments: { status: "pending" } }),
        );

        const content = Arr.isArray(raw.content) ? raw.content : [];

        const imageSizes = Arr.filterMap(content, (item) => {
          const decoded = Schema.decodeUnknownOption(
            Schema.Struct({ type: Schema.Literal("image"), data: Schema.String }),
          )(item);

          return Option.match(decoded, {
            onNone: () => Result.failVoid,
            onSome: ({ data }) => Result.succeed(Buffer.from(data, "base64").byteLength),
          });
        });

        const firstText = Arr.findFirst(content, (item) =>
          Option.isSome(Schema.decodeUnknownOption(TextItem)(item)),
        ).pipe(
          Option.flatMap((item) => Schema.decodeUnknownOption(TextItem)(item)),
          Option.map(({ text }) => text),
          Option.getOrElse(() => "{}"),
        );

        const notes = yield* decodeNotes(
          Schema.decodeOption(Schema.fromJsonString(Schema.Json))(firstText).pipe(
            Option.getOrElse(() => null),
          ),
        );

        return { imageSizes, notes };
      }).pipe(
        Effect.scoped,
        Effect.provide([answerBytes.pipe(measureAndBudget, servicesWith), FetchHttpClient.layer]),
      );

    return Effect.gen(function* () {
      const unbounded = yield* runScenario(Option.none());

      assert.equal(unbounded.notes.annotations.length, 2);
      assert.equal(unbounded.imageSizes.length, 4, "2 context + 2 detail images");

      const [ctx0 = 0, det0 = 0, ctx1 = 0, det1 = 0] = unbounded.imageSizes;

      assert.ok(det1 > 0, "second detail image has positive size");

      // Tight budget: fits page 0 (context+detail) + page 1 context, NOT page 1 detail.
      const tightBudget = ctx0 + det0 + ctx1 + Math.floor(det1 / 2);
      const bounded = yield* runScenario(Option.some(tightBudget));

      assert.equal(
        bounded.notes.annotations.length,
        1,
        "page 1 is deferred because its detail image pushes total bytes over answerBytes",
      );
      assert.equal(bounded.notes.remaining, 1);
      assert.equal(bounded.imageSizes.length, 2);
    }).pipe(Effect.runPromise);
  });
});
