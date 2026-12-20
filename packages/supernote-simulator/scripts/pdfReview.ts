/**
 * Whole-plan PDF review, end to end: the real plugin in the simulated Nomad, a real workerd stack
 * (Durable Object SQLite and R2) and the official MCP client as the agent.
 *
 * Page numbers: the user counts pages from 1 ("display numbering"); the SDK, the server's page map
 * and the plugin count from 0. Display pages 2, 6 and 11 are pages 1, 5 and 10; display page 4,
 * marked and then erased, is page 3.
 */

import { isDeepStrictEqual } from "node:util";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Effect, FileSystem, Match, Option, Path, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import type { HttpClient } from "effect/http";
import * as Str from "effect/String";

import { readPdfIndependent, type ParsedPdf } from "../../../test/fixtures/pdfRead.ts";
import {
  FileAnswer,
  overHttp,
  parsed,
  ReviewedNotes,
  reviewRoutes,
  ReviewsAnswer,
  type ReviewFile,
} from "../../../test/fixtures/reviews.ts";
import type { SupernoteDevice } from "../src/device.ts";
import { loadLongPlanFixture, type LongPlanSectionJson } from "../src/fixtures.ts";
import type { PageReferences } from "../src/inkCheck.ts";
import { markSidecarPathFor } from "../src/marks.ts";
import { sha256Hex } from "../src/pdf.ts";
import type { NetworkController } from "../src/network.ts";
import {
  captureWhileHeld,
  check,
  fail,
  type ReviewEvidence,
  type ReviewScenarioError,
  toScenarioError,
} from "./reviewEvidence.ts";
import { proveInkReceived } from "./inkProof.ts";
import { showList, showPlanCard } from "./planNavigation.ts";

/** Display pages 2, 6 and 11. */
export const MARKED_PAGES = [1, 5, 10] as const;

/** Display page 4: marked, then fully erased. */
export const ERASED_PAGE = 3;

export const FIXTURE_OF_PAGE = { 1: "plan-02", 5: "plan-06", 10: "plan-11" } as const;

export type ReviewPageInkState = "marked" | "erased" | "untouched";

export const reviewPageInkState = (page: number): ReviewPageInkState =>
  Arr.contains(MARKED_PAGES, page) ? "marked" : page === ERASED_PAGE ? "erased" : "untouched";

export const reviewPageCaption = (page: number, state: ReviewPageInkState): string => {
  const displayPage = page + 1;

  return Match.value(state).pipe(
    Match.when("marked", () => `Page ${displayPage} with the user's ink`),
    Match.when("erased", () => `Page ${displayPage} after erasing all marks (no ink)`),
    Match.when("untouched", () => `Page ${displayPage} untouched without ink`),
    Match.exhaustive,
  );
};

const Published = Schema.Struct({
  documentId: Schema.String,
  revision: Schema.Finite,
  sessionId: Schema.String,
});

export const Updated = Schema.Struct({ documentId: Schema.String, revision: Schema.Finite });

const PrivateAuth = Schema.fromJsonString(
  Schema.Struct({
    auth: Schema.NullOr(
      Schema.Struct({ deviceId: Schema.String, token: Schema.String, origin: Schema.String }),
    ),
  }),
);

/** One synthetic line per section, so the PDF has body text under every figure. */
const bodyOf = (section: LongPlanSectionJson) => `Body of ${section.id}: decide before launch.`;

const decodeFigureFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json));

/** The figure without its caption: the body line takes its place, so each section stays one page. */
const withoutCaption = (figure: Schema.Json): Schema.Json =>
  Option.match(decodeFigureFields(figure), {
    onNone: () => figure,
    onSome: (fields) => Rec.remove(fields, "caption"),
  });

export interface ReviewPlan {
  readonly title: string;
  readonly sections: ReadonlyArray<LongPlanSectionJson>;
}

/**
 * The 12-section long plan (`fixtures/longplan`), each section with a body line instead of its
 * figure caption.
 */
export const reviewPlan = (revision: 1 | 2, title?: string) =>
  Effect.map(loadLongPlanFixture(revision), (plan) => ({
    title: title ?? plan.title,
    sections: Arr.map(plan.sections, (section) => {
      const base = { id: section.id, title: section.title, body: bodyOf(section) };

      return section.figure === undefined
        ? base
        : { ...base, figure: withoutCaption(section.figure) };
    }),
  }));

export const sectionJson = (section: LongPlanSectionJson): Schema.Json =>
  section.figure === undefined
    ? { id: section.id, title: section.title, body: section.body }
    : { id: section.id, title: section.title, body: section.body, figure: section.figure };

export const decodeJson = <S extends Schema.Top & Schema.Decoder<unknown>>(
  text: string,
  schema: S,
) =>
  Schema.decodeEffect(Schema.fromJsonString(schema))(text).pipe(Effect.mapError(toScenarioError));

export interface Workspace {
  readonly stackUrl: string;
  readonly pinnedOrigin: string;
  readonly projectKey: string;
  readonly agent: Client;
  readonly network: NetworkController;
  readonly evidence: ReviewEvidence;
}

export interface TabletAuth {
  readonly deviceId: string;
  readonly token: string;
}

/** Pairs a booted tablet through the pairing screen and reads back its token. */
export const pairTablet = (device: SupernoteDevice, origin: string, code: string) =>
  Effect.gen(function* () {
    yield* device.waitForText("Pair with Manual");
    yield* device.tap("Advanced");
    yield* device.type("https://manual.example.com", origin);
    yield* device.type("HA6S-JSAY", code);
    yield* device.type("Nomad", device.name);
    yield* device.tap("Pair");
    yield* device.waitForText(/Paired with/u);

    const raw = yield* Effect.tryPromise({
      try: () =>
        device.storage.readPrivateText(device.storage.privateRoot, "state/manual-state.json"),
      catch: toScenarioError,
    });

    const state = yield* Schema.decodeEffect(PrivateAuth)(raw ?? "").pipe(
      Effect.mapError(toScenarioError),
    );

    if (state.auth === null) return yield* fail(`${device.name}: no auth after pairing`);

    return { deviceId: state.auth.deviceId, token: state.auth.token } satisfies TabletAuth;
  });

/** Publishes the plan as the agent; returns its ids. */
export const publishPlan = (ws: Workspace, plan: ReviewPlan) =>
  Effect.gen(function* () {
    const answer = yield* ws.evidence.call(ws.agent, "manual_publish", {
      projectKey: ws.projectKey,
      title: plan.title,
      sections: Arr.map(plan.sections, sectionJson),
    });

    yield* check(!answer.isError, `manual_publish failed: ${answer.text}`);

    return yield* decodeJson(answer.text, Published);
  });

/** Opens the plugin view via the Manual toolbar button (or config button) if it is closed. */
const ensurePluginVisible = (device: SupernoteDevice) =>
  Effect.gen(function* () {
    if (device.core.isPluginViewVisible()) return;

    if (device.currentFile().filePath !== "") {
      yield* device.pressToolbarButton(101);
    } else {
      device.core.emitConfigButtonPress();
    }

    yield* device.waitFor(() => device.core.isPluginViewVisible(), {
      label: "plugin view visible before home capture",
    });
  });

/** Inspect a receipt only after the non-visual gesture is acknowledged. */
export const inspectReceipt = (device: SupernoteDevice) =>
  Effect.gen(function* () {
    yield* device.waitFor(
      () =>
        Arr.some(
          device.network.getLog(),
          (entry) => Str.endsWith("/submit")(entry.url) && entry.status === 200,
        ),
      { label: "review acknowledged", timeoutMs: 60_000 },
    );
    yield* check(!device.core.isPluginViewVisible(), "successful send leaves the PDF open");
    yield* device.pressToolbarButton("Manual");
    yield* device.waitForText("Review of v1 sent");
    yield* device.tap("Review details");
  });

/** Presses Open on the latest document and waits until Supernote shows the PDF. */
export const openPlanPdf = (params: {
  readonly device: SupernoteDevice;
  readonly evidence: ReviewEvidence;
  readonly planTitleMatch: string;
  readonly versionLabel: string;
  readonly button: string;
}) =>
  Effect.gen(function* () {
    const { device, evidence } = params;
    const before = device.currentFile().filePath;

    yield* ensurePluginVisible(device);
    yield* device.emitLifeState(2);
    yield* showList(device);
    yield* device.waitForText(params.planTitleMatch);
    yield* device.waitForText(params.versionLabel);

    if (params.versionLabel === "v2") yield* device.waitForText("Review of v1 answered");

    yield* evidence.ui(
      device,
      `plans-${params.versionLabel}`,
      `Manual with "${params.button}"`,
      `Manual is visible with "${params.button}" ready for ${params.versionLabel}`,
    );
    yield* device.tapWithin(params.planTitleMatch, params.button);

    yield* device.waitFor(
      () =>
        !device.core.isPluginViewVisible() &&
        device.currentFile().filePath !== before &&
        Str.endsWith(".pdf")(device.currentFile().filePath),
      { label: `${params.button} opens the PDF`, timeoutMs: 60_000 },
    );

    return device.currentFile().filePath;
  });

/** Sections in plan order, each with the page map entries of its pages. */
const pagesBySection = (file: ReviewFile) =>
  Arr.map(Arr.dedupe(Arr.map(file.pages, (page) => page.sectionId)), (sectionId) => ({
    sectionId,
    pages: Arr.filter(file.pages, (page) => page.sectionId === sectionId),
  }));

const solid = (text: string) => Str.replaceAll(/\s+/gu, "")(text);

// The figure JSON lists its drawn items under the key "shapes".
const FigureItems = Schema.Struct(
  Rec.singleton("shapes", Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) }))),
);

/** The text items of a section's figure, which the PDF's text layer carries too. */
const figureTexts = (section: LongPlanSectionJson): ReadonlyArray<string> =>
  Option.match(Schema.decodeUnknownOption(FigureItems)(section.figure), {
    onNone: () => [],
    onSome: (figure) =>
      Arr.flatMap(figure.shapes, (item) => (item.text === undefined ? [] : [item.text])),
  });

/**
 * The server's review PDF of this plan: page size and count, a page map that covers every section
 * in order with consecutive pages, and each section's title, body and figure text on its own pages.
 */
export const verifyReviewPdf = (params: {
  readonly plan: ReviewPlan;
  readonly file: ReviewFile;
  readonly bytes: Uint8Array;
}) =>
  Effect.gen(function* () {
    const { plan, file, bytes } = params;
    const pdf: ParsedPdf = yield* readPdfIndependent(bytes);

    yield* check(
      pdf.pageCount === file.pageCount,
      `PDF has ${pdf.pageCount} pages, map says ${file.pageCount}`,
    );
    yield* check(file.pageCount >= 12, `expected at least 12 pages, got ${file.pageCount}`);
    yield* check(file.pages.length === file.pageCount, "one page map entry per page");

    yield* Effect.forEach(
      pdf.pages,
      (page, index) =>
        check(
          Math.abs(page.widthPt - 336.96) < 0.01 && Math.abs(page.heightPt - 449.28) < 0.01,
          `page ${index} is ${page.widthPt}x${page.heightPt} pt, not 336.96x449.28`,
        ),
      { concurrency: 1 },
    );

    yield* Effect.forEach(
      file.pages,
      (entry, index) =>
        check(entry.page === index, `page map entry ${index} names page ${entry.page}`),
      { concurrency: 1 },
    );

    const grouped = pagesBySection(file);

    yield* check(
      Arr.join(
        Arr.map(grouped, (group) => group.sectionId),
        ",",
      ) ===
        Arr.join(
          Arr.map(plan.sections, (section) => section.id),
          ",",
        ),
      "page map lists every section once, in plan order",
    );

    yield* Effect.forEach(
      grouped,
      ({ sectionId, pages }) =>
        Effect.gen(function* () {
          const found = Arr.findFirst(plan.sections, (s) => s.id === sectionId);

          if (Option.isNone(found)) return yield* fail(`unknown section ${sectionId}`);

          const section = found.value;

          yield* Effect.forEach(
            pages,
            (entry, index) =>
              check(
                entry.sectionPage === index &&
                  entry.sectionPages === pages.length &&
                  entry.sectionTitle === section.title &&
                  (index === 0 || entry.page === (pages[index - 1]?.page ?? -2) + 1),
                `section ${sectionId}: page ${entry.page} is not its consecutive page ${index}`,
              ),
            { concurrency: 1 },
          );

          const text = solid(
            Arr.join(
              Arr.map(pages, ({ page }) => pdf.pages[page]?.text ?? ""),
              "",
            ),
          );

          const wanted = [section.title, section.body, ...figureTexts(section)];

          yield* Effect.forEach(
            wanted,
            (piece) =>
              check(
                Str.includes(solid(piece))(text),
                `section ${sectionId}: "${piece}" missing from its pages`,
              ),
            { concurrency: 1 },
          );
        }),
      { concurrency: 1 },
    );

    return { pageCount: file.pageCount, grouped };
  });

/** Reads a file of the tablet's storage. */
export const readTabletFile = (device: SupernoteDevice, path: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    return yield* fs.readFile(device.resolveExternalPath(path));
  }).pipe(Effect.mapError(toScenarioError));

export const countRequests = (
  network: NetworkController,
  from: number,
  match: (url: string, method: string) => boolean,
) => Arr.filter(Arr.drop(network.getLog(), from), (entry) => match(entry.url, entry.method)).length;

const isBegin = (url: string, method: string) =>
  method === "POST" && Str.endsWith("/v1/device/reviews")(new URL(url).pathname);

const isPageUpload = (url: string, method: string) =>
  method === "POST" && /\/v1\/device\/reviews\/[^/]+\/pages\/\d+$/u.test(new URL(url).pathname);

const isSubmit = (url: string, method: string) =>
  method === "POST" && Str.endsWith("/submit")(new URL(url).pathname);

export const reviewRequests = { isBegin, isPageUpload, isSubmit };

/**
 * Checks one received page image against its references, with the page without ink, the ink moved
 * and the other marked pages as negative controls (`inkProof.ts`).
 */
export const checkReceivedPage = (params: {
  readonly received: Uint8Array;
  readonly references: PageReferences;
  readonly otherPages: ReadonlyArray<PageReferences>;
  readonly label: string;
}) =>
  proveInkReceived(params).pipe(
    Effect.mapError(toScenarioError),
    // Each full-page comparison occupies the JS thread for seconds. Let the HTTP
    // client process idle socket closures before the next page or MCP request.
    Effect.tap(() => Effect.yieldNow),
  );

export interface MainPathResult {
  readonly documentId: string;
  readonly sessionId: string;
  readonly reviewId: string;
  readonly pageCount: number;
  readonly v1Path: string;
  readonly v2Path: string;
}

/**
 * Steps 1 to 3: publish, open the whole plan, mark pages 2, 6 and 11 (display), mark and erase page
 * 4, press Send review once, let the agent read the set and answer with v2, and open v2.
 */
export const runMainPath = (params: {
  readonly ws: Workspace;
  readonly device: SupernoteDevice;
  readonly tablet: TabletAuth;
  readonly planTitleMatch: string;
}): Effect.Effect<
  MainPathResult,
  ReviewScenarioError,
  FileSystem.FileSystem | Path.Path | HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    const { ws, device, tablet } = params;
    const { evidence, network } = ws;
    const routes = reviewRoutes(overHttp(ws.stackUrl, tablet.token));

    evidence.setScene("main");

    const plan = yield* reviewPlan(1);
    const published = yield* publishPlan(ws, plan);

    const v1Path = yield* openPlanPdf({
      device,
      evidence,
      planTitleMatch: params.planTitleMatch,
      versionLabel: "v1",
      button: "Open ›",
    });

    yield* check(
      Str.startsWith("Document/Manual/")(v1Path) || Str.includes("/Document/Manual/")(v1Path),
      `PDF saved outside Document/Manual: ${v1Path}`,
    );

    // 1. The PDF on the tablet is the server's review PDF, from the real route.
    const fileAnswer = yield* routes.file(published.documentId, 1);
    const { reviewFile: file } = yield* parsed(fileAnswer, FileAnswer);
    const pdfAnswer = yield* routes.pdf(published.documentId, 1);

    yield* check(pdfAnswer.status === 200, `review.pdf HTTP ${pdfAnswer.status}`);

    const served = yield* sha256Hex(pdfAnswer.bytes);
    const onTablet = yield* device.sha256(v1Path);

    yield* check(
      served === file.sha256 && onTablet === file.sha256,
      "tablet PDF, served PDF and page map hash agree",
    );

    const verified = yield* verifyReviewPdf({ plan, file, bytes: pdfAnswer.bytes });

    yield* Effect.forEach(
      Arr.range(0, verified.pageCount - 1),
      (page) =>
        Effect.flatMap(device.renderPagePng(v1Path, page, false), (png) =>
          evidence.png(
            `pdf-page-${Str.padStart(2, "0")(String(page + 1))}-clean`,
            png,
            `Review PDF page ${page + 1} as opened`,
            {
              kind: "device-render",
              proves: `v1 review PDF display page ${page + 1} (${file.pages[page]?.sectionId ?? "section"}) rendered cleanly by pdf.js as opened`,
            },
          ),
        ),
      { concurrency: 1 },
    );

    // 2. Pen marks on display pages 2, 6 and 11, and page 4 marked then fully erased.
    device.setMarkPagesListsErasedPages(true);

    yield* Effect.forEach(
      MARKED_PAGES,
      (page) => device.writeFixtureOn(page, FIXTURE_OF_PAGE[page], v1Path),
      { concurrency: 1 },
    );
    yield* device.writeFixtureOn(ERASED_PAGE, "plan-06", v1Path);
    yield* device.erasePage(ERASED_PAGE, { filePath: v1Path });

    const references = yield* Effect.forEach(
      MARKED_PAGES,
      (page) => device.renderPageReferences(page, v1Path),
      { concurrency: 1 },
    );

    const erasedReferences = yield* device.renderPageReferences(ERASED_PAGE, v1Path);

    yield* check(
      Buffer.from(erasedReferences.blank).equals(Buffer.from(erasedReferences.marked)),
      "page 4 shows no ink after erasing",
    );

    yield* Effect.forEach(
      Arr.range(0, verified.pageCount - 1),
      (page) =>
        Effect.flatMap(device.renderPagePng(v1Path, page, true), (png) => {
          const state = reviewPageInkState(page);
          const sectionId = file.pages[page]?.sectionId ?? "section";

          const proves = Match.value(state).pipe(
            Match.when(
              "marked",
              () =>
                `v1 display page ${page + 1} (${sectionId}) rendered by pdf.js with handwritten review ink`,
            ),
            Match.when(
              "erased",
              () =>
                `v1 display page ${page + 1} (${sectionId}) rendered by pdf.js after erasing all marks: no visible ink remains`,
            ),
            Match.when(
              "untouched",
              () =>
                `v1 display page ${page + 1} (${sectionId}) rendered by pdf.js untouched without ink`,
            ),
            Match.exhaustive,
          );

          return evidence.png(
            `pdf-page-${Str.padStart(2, "0")(String(page + 1))}-marked`,
            png,
            reviewPageCaption(page, state),
            { kind: "device-render", proves },
          );
        }),
      { concurrency: 1 },
    );

    const pdfBefore = yield* device.sha256(v1Path);
    const markBefore = yield* readTabletFile(device, markSidecarPathFor(v1Path));

    // 3. One press of Send review in the native toolbar.
    yield* check(
      Arr.some(
        device.visibleButtons(1),
        (button) => button.id === 103 && button.name === "Send review",
      ),
      "the DOC toolbar shows Send review (103)",
    );

    yield* evidence.toolbarSchematic({
      device,
      name: "toolbar",
      caption: `DOC toolbar: ${Arr.join(
        Arr.map(device.visibleButtons(1), (b) => `${b.name} (${b.id})`),
        ", ",
      )}`,
      proves:
        "DOC toolbar lists Open latest (105), Send review (103) and Manual (101) while the PDF is open; Send review (103) is pressed",
      pressedButtonId: 103,
      totalPages: verified.pageCount,
    });

    const logStart = network.getLog().length;

    yield* captureWhileHeld({
      network,
      device,
      evidence,
      pathMatch: "/submit",
      name: "sending",
      caption: "Send review pressed: sending in progress",
      proves: "The PDF stays visible while submission is in flight",
      action: device.pressToolbarButton(103),
    });

    yield* inspectReceipt(device);
    yield* device.waitForText("Sent", 60_000);
    yield* device.waitForText("Pages 2, 6, 11 → My workspace");
    yield* evidence.ui(
      device,
      "receipt",
      "Receipt after one Send review",
      "Receipt shows Sent for pages 2, 6 and 11 in My workspace",
    );

    yield* check(countRequests(network, logStart, isBegin) === 1, "one review begun");
    yield* check(countRequests(network, logStart, isPageUpload) === 3, "three page uploads");
    yield* check(countRequests(network, logStart, isSubmit) === 1, "one submit");

    const listed = yield* Effect.flatMap(routes.list(published.documentId), (answer) =>
      parsed(answer, ReviewsAnswer),
    );

    yield* check(listed.reviews.length === 1, `server holds ${listed.reviews.length} reviews`);

    const review = listed.reviews[0];

    if (review === undefined) return yield* fail("no review");

    yield* check(review.state === "submitted", `review is ${review.state}`);
    const expected = Arr.join(Arr.map(review.expected, String), ",");

    yield* check(expected === "1,5,10", `review pages ${expected}`);
    yield* check(
      review.missing.length === 0 && review.unreadable.length === 0,
      "no missing or unreadable pages",
    );
    yield* check(
      Str.includes("Pages 2, 6, 11 → My workspace")(device.text()) &&
        !Str.includes("Erased ·")(device.text()) &&
        isDeepStrictEqual(review.received, MARKED_PAGES) &&
        review.cleared.length === 0,
      "The receipt and server omit page 4, erased before its first submission",
    );

    // The agent reads one complete set through MCP.
    evidence.setScene("agent");

    const notesAnswer = yield* evidence.call(ws.agent, "manual_annotations", {
      sessionId: published.sessionId,
      includePageImages: true,
    });

    const notes = yield* decodeJson(notesAnswer.text, ReviewedNotes);

    yield* check(notes.reviews.length === 1, `agent sees ${notes.reviews.length} reviews`);

    const set = notes.reviews[0];

    yield* check(
      set !== undefined &&
        set.id === review.id &&
        set.unread === 0 &&
        set.returned === 3 &&
        set.annotationIds.length === 3 &&
        notes.remaining === 0,
      "one complete set of three pages, none unread",
    );

    yield* check(
      notes.annotations.length === 3,
      `agent got ${notes.annotations.length} annotations`,
    );
    yield* check(
      notesAnswer.pageImages.length === 3,
      `agent got ${notesAnswer.pageImages.length} page images`,
    );
    yield* check(
      notesAnswer.detailImages.length === 3,
      `agent got ${notesAnswer.detailImages.length} handwriting details, one per page expected`,
    );

    yield* Effect.forEach(
      notes.annotations,
      (annotation, index) =>
        Effect.gen(function* () {
          const page = MARKED_PAGES[index] ?? -1;
          const mapEntry = file.pages[page];

          yield* check(
            annotation.review?.id === review.id,
            `annotation ${index} belongs to the review`,
          );
          yield* check(
            annotation.review?.page === page,
            `annotation ${index} is page ${annotation.review?.page}, expected ${page}`,
          );
          yield* check(
            isDeepStrictEqual(annotation.review?.source, mapEntry),
            `annotation ${index} source is the page map entry of page ${page}`,
          );
        }),
      { concurrency: 1 },
    );

    // Each received page image carries the ink where it was drawn. Its handwriting detail follows it.
    const imageOfPage = notesAnswer.pageImages;

    yield* Effect.forEach(
      MARKED_PAGES,
      (page, index) =>
        Effect.gen(function* () {
          const received = imageOfPage[index];
          const refs = references[index];

          if (received === undefined || refs === undefined)
            return yield* fail(`no image for page ${page}`);

          yield* checkReceivedPage({
            received,
            references: refs,
            otherPages: Arr.filter(references, (_, other) => other !== index),
            label: `display page ${page + 1}`,
          });
        }),
      { concurrency: 1 },
    );

    // One revision answers the whole review.
    const plan2 = yield* reviewPlan(2);

    const updated = yield* evidence.call(ws.agent, "manual_update", {
      documentId: published.documentId,
      baseRevision: 1,
      resolves: [review.id],
      sections: Arr.map(plan2.sections, sectionJson),
      note: "Answers the whole review of pages 2, 6 and 11.",
    });

    const v2 = yield* decodeJson(updated.text, Updated);

    yield* check(v2.revision === 2, `revision ${v2.revision}`);

    // The tablet opens v2 as a new file; capture the revised v2 pages rendered by pdf.js, then
    // reopen v1 to prove v1 and its original ink survived unchanged.
    evidence.setScene("v2");

    const v2Path = yield* openPlanPdf({
      device,
      evidence,
      planTitleMatch: params.planTitleMatch,
      versionLabel: "v2",
      button: "Open ›",
    });

    yield* check(v2Path !== v1Path, "v2 is a new file");

    const file2Answer = yield* routes.file(published.documentId, 2);
    const { reviewFile: file2 } = yield* parsed(file2Answer, FileAnswer);

    const revisedSectionIds = Arr.filterMap(MARKED_PAGES, (page) => {
      const sectionId = file.pages[page]?.sectionId;

      return sectionId === undefined ? Result.failVoid : Result.succeed(sectionId);
    });

    yield* Effect.forEach(
      revisedSectionIds,
      (sectionId) =>
        Effect.gen(function* () {
          const entry = Arr.findFirst(
            file2.pages,
            (candidate) => candidate.sectionId === sectionId,
          );

          if (Option.isNone(entry)) {
            return yield* fail(`v2 page map missing revised section ${sectionId}`);
          }

          const page = entry.value.page;
          const displayPage = Str.padStart(2, "0")(String(page + 1));
          const png = yield* device.renderPagePng(v2Path, page, false);

          yield* evidence.png(
            `pdf-page-${displayPage}-${sectionId}`,
            png,
            `v2 PDF page ${page + 1} (${sectionId}) as opened`,
            {
              kind: "device-render",
              proves: `Opened v2 PDF display page ${page + 1} (${sectionId}) shows the agent's revision rendered by pdf.js`,
            },
          );
        }),
      { concurrency: 1 },
    );

    // Reopen v1 via Earlier versions and render page 2 with its original ink to prove v1 and its .mark survived.
    yield* ensurePluginVisible(device);
    yield* showPlanCard({
      device,
      planTitleMatch: params.planTitleMatch,
      versionLabel: "v2",
    });
    yield* device.tapWithin(params.planTitleMatch, "Open v1");

    yield* device.waitFor(
      () => !device.core.isPluginViewVisible() && device.currentFile().filePath === v1Path,
      { label: "Open v1 reopens the original v1 PDF", timeoutMs: 30_000 },
    );

    const reopenedV1Page = MARKED_PAGES[0];
    const reopenedV1Section = file.pages[reopenedV1Page]?.sectionId ?? "rollout";
    const reopenedV1Png = yield* device.renderPagePng(v1Path, reopenedV1Page, true);

    yield* evidence.png(
      `v1-reopened-page-${Str.padStart(2, "0")(String(reopenedV1Page + 1))}-${reopenedV1Section}-marked`,
      reopenedV1Png,
      `Reopened v1 PDF page ${reopenedV1Page + 1} (${reopenedV1Section}) with original ink`,
      {
        kind: "device-render",
        proves: `Reopened v1 PDF display page ${reopenedV1Page + 1} (${reopenedV1Section}) keeps its original handwritten marks intact after opening v2`,
      },
    );

    yield* check((yield* device.sha256(v1Path)) === pdfBefore, "v1 PDF bytes unchanged");

    const markAfter = yield* readTabletFile(device, markSidecarPathFor(v1Path));

    yield* check(
      Buffer.from(markAfter).equals(Buffer.from(markBefore)),
      "v1 .mark ink file unchanged",
    );

    return {
      documentId: published.documentId,
      sessionId: published.sessionId,
      reviewId: review.id,
      pageCount: verified.pageCount,
      v1Path,
      v2Path,
    } satisfies MainPathResult;
  }).pipe(Effect.mapError(toScenarioError));
