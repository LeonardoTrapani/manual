#!/usr/bin/env node
/** Synthetic Field guide round trip. All data stays on loopback or in the evidence directory. */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Console, Effect, FileSystem, Layer, Path, Schema } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { sumAll } from "effect/Number";
import * as Str from "effect/String";

import { call, mcpClient, request } from "../../../apps/cloud/test/fixtures/clients.ts";
import { sha256 } from "../../../src/core/ids.ts";
import { appConfig, nodeApp } from "../../../test/fixtures/node/app.ts";
import {
  overHttp,
  parsed,
  ReviewedNotes,
  ReviewAnswer,
  reviewRoutes,
  ReviewsAnswer,
  SubmitAnswer,
} from "../../../test/fixtures/reviews.ts";
import { PLUGIN_RELEASE } from "../../../src/protocol/device.ts";
import { SupernoteDevice } from "../src/device.ts";
import { markSidecarPathFor } from "../src/marks.ts";
import { NetworkController, type RawHttpRequest } from "../src/network.ts";
import { inspectPdfBytes } from "../src/pdf.ts";
import { decodePng } from "../src/png.ts";
import { manualSetup, setupWithCode } from "./onboarding.ts";
import { decodeJson, inspectReceipt, openPlanPdf, pairTablet } from "./pdfReview.ts";
import {
  captureWhileHeld,
  check,
  fail,
  ReviewEvidence,
  toScenarioError,
} from "./reviewEvidence.ts";

const title = "Field guide";

const Link = Schema.Struct({
  upload: Schema.Struct({ url: Schema.String, method: Schema.Literal("PUT") }),
  picker: Schema.Struct({ url: Schema.String }),
  expiresAt: Schema.String,
});

const Receipt = Schema.Struct({
  documentId: Schema.String,
  sessionId: Schema.String,
  revision: Schema.Int,
  sha256: Schema.String,
  byteLength: Schema.Int,
  pageCount: Schema.Int,
});

type Receipt = typeof Receipt.Type;

const linkFor = (agent: Client, args: Readonly<Record<string, Schema.Json>>) =>
  Effect.map(call(agent, "manual_upload_pdf", args, Link), ({ data }) => data);

/** Record destinations, version, sizes and whether PDF bytes appeared. Never retain credentials. */
class StoryNetwork extends NetworkController {
  readonly traffic: Array<{
    method: string;
    path: string;
    bytes: number;
    pdf: boolean;
    version: string;
  }> = [];

  override send(req: RawHttpRequest) {
    this.traffic.push({
      method: req.method,
      path: new URL(req.url).pathname,
      version: req.headers["X-Manual-Plugin-Version"] ?? "",
      bytes: req.body?.byteLength ?? 0,
      pdf: Buffer.from(req.body ?? []).includes("%PDF-"),
    });

    return super.send(req);
  }
}

const connect = (legacyUnsignedInk: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "manual-pdf-first-" });
    const config = appConfig({ dataDir, projects: [{ key: "guide", label: title }] });

    const app = yield* Effect.acquireRelease(
      Effect.tryPromise({ try: () => nodeApp(config), catch: toScenarioError }),
      (running) =>
        Effect.tryPromise({ try: running.close, catch: toScenarioError }).pipe(Effect.orDie),
    );

    const { url } = yield* Effect.tryPromise({ try: app.listen, catch: toScenarioError });
    const agent = yield* mcpClient(url, app.store.createAgentToken("Field guide proof").token);
    const setup = yield* setupWithCode(agent);
    const network = new StoryNetwork();
    const origin = "https://manual.sim.local";

    network.mapOrigin(origin, url);

    const device = yield* SupernoteDevice.make({ network, legacyUnsignedInk });

    device.setIntervalsPaused(true);
    yield* device.start();

    const tablet = yield* pairTablet(device, origin, setup.pairingCode.code);
    const paired = yield* manualSetup(agent);

    yield* check(
      paired.pairedTablets[0]?.pluginVersion === "0.1.0-alpha.5" &&
        paired.pairedTablets[0].pluginCurrent ===
          (String(PLUGIN_RELEASE) === paired.pairedTablets[0].pluginVersion) &&
        paired.pairingCode.code === null &&
        !paired.pairingCode.new,
      "paired Nomad reported the alpha.5 plugin",
    );

    const get = overHttp(url, tablet.token);

    return { agent, device, network, get, routes: reviewRoutes(get) };
  });

type Workspace = Effect.Success<ReturnType<typeof connect>>;

const upload = (
  ws: Workspace,
  pdf: Uint8Array,
  previous?: { documentId: string; reviewId: string },
) =>
  Effect.gen(function* () {
    const target =
      previous === undefined
        ? { title, projectKey: "guide" }
        : {
            documentId: previous.documentId,
            baseRevision: 1,
            resolves: [previous.reviewId],
            note: "Centred the label and kept the 75% rule.",
          };

    const { upload: link } = yield* linkFor(ws.agent, target);

    const sent = yield* HttpClient.execute(
      HttpClientRequest.bodyUint8Array(HttpClientRequest.put(link.url), pdf, "application/pdf"),
    );

    const text = yield* sent.text;

    yield* check(sent.status === 201, `PUT returned ${sent.status} · ${text}`);

    const receipt = yield* decodeJson(text, Receipt);
    const inspected = yield* inspectPdfBytes(pdf);

    yield* check(
      pdf.byteLength > 65_536 && receipt.byteLength === pdf.byteLength,
      "raw PDF over 64 KiB",
    );
    yield* check(receipt.sha256 === sha256(pdf), "raw PDF digest");
    yield* check(
      receipt.pageCount === 36 && inspected.pageCount === receipt.pageCount,
      "36 pages counted independently",
    );

    if (previous === undefined) {
      yield* check(receipt.revision === 1, "initial revision");
    } else {
      yield* check(
        receipt.documentId === previous.documentId && receipt.revision === 2,
        "next revision of the same PDF",
      );
    }

    return receipt;
  });

const open = (ws: Workspace, evidence: ReviewEvidence, receipt: Receipt) =>
  Effect.gen(function* () {
    const { device } = ws;
    const versionLabel = `v${receipt.revision}`;

    const path = yield* openPlanPdf({
      device,
      evidence,
      planTitleMatch: `${title} ${versionLabel} Open ›`,
      versionLabel,
      button: "Open ›",
    });

    yield* check(
      Str.includes(`Document/Manual/${title} ${versionLabel}`)(path),
      `unexpected saved path ${path}`,
    );
    yield* check(
      (yield* device.sha256(path)) === receipt.sha256,
      `${versionLabel} saved unchanged`,
    );

    return path;
  });

const circle = {
  thickness: 7,
  points: Arr.map(Arr.range(0, 180), (i) => {
    const angle = (i * Math.PI) / 90;

    return { x: 210 + 126 * Math.cos(angle), y: 445 + 45 * Math.sin(angle), pressure: 0.7 };
  }),
};

/**
 * The points of the pen trajectory with ink of each colour within 2 px of them, excluding the label
 * itself. Pen and overlay strokes are 2 to 4 px wide, so a point counts when its 5x5 neighbourhood
 * holds any such pixel; it counts as white when the whole neighbourhood is.
 */
const inkCounts = (png: Uint8Array) => {
  const { width, height, data } = decodePng(png);

  const centres = Arr.dedupeWith(
    Arr.map(circle.points, ({ x, y }) => ({
      x: Math.round((x * width) / 1324),
      y: Math.round((y * height) / 1872),
    })),
    (a, b) => a.x === b.x && a.y === b.y,
  );

  const neighbourhoods = Arr.map(centres, ({ x, y }) =>
    Arr.flatMap(Arr.range(-2, 2), (dy) =>
      Arr.map(Arr.range(-2, 2), (dx) => 4 * ((y + dy) * width + x + dx)),
    ),
  );

  const pixel = (at: number) => [data[at] ?? 0, data[at + 1] ?? 0, data[at + 2] ?? 0] as const;

  const near = (matches: (r: number, g: number, b: number) => boolean) =>
    Arr.filter(neighbourhoods, (offsets) => Arr.some(offsets, (at) => matches(...pixel(at))))
      .length;

  const isWhite = (r: number, g: number, b: number) => Math.min(r, g, b) > 245;

  return {
    width,
    height,
    sampled: neighbourhoods.length,
    red: near((r, g, b) => r >= 195 && g <= 35 && b <= 35),
    black: near((r, g, b) => Math.max(r, g, b) < 60),
    white: Arr.filter(neighbourhoods, (offsets) =>
      Arr.every(offsets, (at) => isWhite(...pixel(at))),
    ).length,
  };
};

const send = (ws: Workspace, evidence: ReviewEvidence, offline: boolean) =>
  Effect.gen(function* () {
    const { device, network } = ws;
    const destination = "Page 2 → My workspace";

    if (offline) {
      network.setOffline(true);
      yield* device.pressToolbarButton("Send review");
      yield* device.waitForText("Queued on this device", 30_000);
      yield* device.waitForText(destination);
      yield* evidence.ui(device, "queued", "Offline", "The review is queued on this device");
      network.setOffline(false);
    }

    yield* captureWhileHeld({
      network,
      device,
      evidence,
      pathMatch: "/submit",
      name: "sending",
      caption: "Sending",
      proves: "Submission held in flight before the server acknowledges the review",
      action: offline
        ? Effect.andThen(device.tap("Retry"), device.waitForText("Sending"))
        : device.pressToolbarButton("Send review"),
    });

    if (!offline) yield* inspectReceipt(device);

    yield* device.waitForText("Sent", 30_000);
    yield* device.waitForText(destination);
    yield* device.waitForText("Field guide · v1");
    yield* evidence.ui(device, "sent", "Sent", "The server acknowledged page 2");
  });

const checkReplay = (ws: Workspace, documentId: string, reviewId: string, promptId: string) =>
  Effect.gen(function* () {
    const repeated = yield* Effect.flatMap(ws.routes.submit(reviewId), (response) =>
      parsed(response, SubmitAnswer),
    );

    const listed = yield* Effect.flatMap(ws.routes.list(documentId), (response) =>
      parsed(response, ReviewsAnswer),
    );

    yield* check(
      repeated.replayed &&
        listed.reviews.length === 1 &&
        repeated.review.prompts[0]?.id === promptId &&
        repeated.review.prompts.length === 1,
      "duplicate submit reused the one annotation",
    );
    yield* check(
      repeated.review.resolvedRevision === null,
      "ambiguous circle remains unresolved after reading",
    );

    return repeated.replayed;
  });

const checkInk = (original: Uint8Array, png: Uint8Array, legacy: boolean) =>
  Effect.gen(function* () {
    const native = inkCounts(original);
    const mcp = inkCounts(png);

    yield* check(
      native.red === 0 && (legacy ? native.white : native.black) > native.sampled * 0.9,
      `unexpected native pen colour · ${native.black} black, ${native.white} white`,
    );
    yield* check(mcp.red > mcp.sampled * 0.9, `red ink missing · ${mcp.red} of ${mcp.sampled}`);

    return { native, mcp };
  });

const readReview = (ws: Workspace, evidence: ReviewEvidence, receipt: Receipt, legacy: boolean) =>
  Effect.gen(function* () {
    const { reviews } = yield* Effect.flatMap(ws.routes.list(receipt.documentId), (response) =>
      parsed(response, ReviewsAnswer),
    );

    const review = reviews[0];

    if (reviews.length !== 1 || review === undefined || review.state !== "submitted")
      return yield* fail("expected one submitted review");

    const prompt = review.prompts[0];

    if (prompt === undefined || review.prompts.length !== 1)
      return yield* fail("expected one marked page");

    const original = yield* ws.get(`/v1/device/prompts/${prompt.id}/image`);

    yield* check(original.status === 200, "original page image available");
    yield* evidence.png(
      "uploaded",
      original.bytes,
      "Page 2 sent by the tablet before the server overlay",
      {
        kind: "device-render",
        proves: legacy ? "Unsigned colour saturates to white" : "Signed black ink",
      },
    );

    const answer = yield* evidence.call(ws.agent, "manual_annotations", {
      sessionId: receipt.sessionId,
      includePageImages: true,
    });

    const notes = yield* decodeJson(answer.text, ReviewedNotes);
    const png = answer.pageImages[0];

    if (png === undefined || answer.pageImages.length !== 1)
      return yield* fail("expected one page image via MCP");

    yield* check(
      notes.annotations[0]?.review?.page === 1 &&
        notes.reviews[0]?.id === review.id &&
        notes.remaining === 0,
      "page 2 belongs to this review",
    );
    yield* check(
      Arr.some(answer.texts, Str.includes(`Page 2 of 36 · "Field guide" v1 · review ${review.id}`)),
      "human page caption",
    );

    const { native, mcp } = yield* checkInk(original.bytes, png, legacy);
    const replayed = yield* checkReplay(ws, receipt.documentId, review.id, prompt.id);

    return { reviewId: review.id, replayed, native, mcp };
  });

const checkLocalTraffic = (traffic: StoryNetwork["traffic"], pdfBytes: number) =>
  Effect.gen(function* () {
    const posts = Arr.filter(traffic, (entry) => entry.method === "POST");
    const id = /^\/v1\/device\/reviews\/([^/]+)\/submit$/u.exec(posts[3]?.path ?? "")?.[1];

    if (id === undefined)
      return yield* fail(
        `missing local submit · ${Arr.join(
          Arr.map(posts, (p) => p.path),
          ", ",
        )}`,
      );

    yield* check(
      posts.length === 4 &&
        posts[0]?.path === "/v1/device/reviews" &&
        posts[1]?.path === `/v1/device/reviews/${id}/pages/6` &&
        posts[2]?.path === `/v1/device/reviews/${id}/pages/8`,
      "only the two marked page uploads",
    );
    yield* check(
      Arr.every(traffic, (entry) => !entry.pdf) &&
        sumAll(Arr.map(traffic, (entry) => entry.bytes)) < pdfBytes,
      "local PDF never uploaded",
    );

    return id;
  });

const localReview = (ws: Workspace, evidence: ReviewEvidence, v1: Uint8Array) =>
  Effect.gen(function* () {
    const { device, network } = ws;

    evidence.setScene("local");

    // Identical bytes under an unregistered path must still require consent.
    const path = yield* device.writeExternalFile("Document/Local copy.pdf", v1);

    device.open(path, 6);
    yield* device.writeOn(6, [circle]);
    yield* device.writeOn(8, [circle]);

    const start = network.traffic.length;

    yield* device.pressToolbarButton("Send review");
    yield* device.waitForText("Pages 7, 9 → My workspace (private)");
    yield* device.waitForText("Local copy.pdf");
    yield* device.waitForText("The original PDF stays on this device");
    yield* evidence.ui(
      device,
      "confirm",
      "Local PDF",
      "Confirmation lists only pages 7 and 9 and the private recipient",
    );
    const beforeConsent = network.traffic.length - start;

    yield* check(beforeConsent === 0, "no requests before consent");
    yield* device.tap("Send review");
    yield* device.waitForText("Sent", 30_000);
    yield* evidence.ui(device, "sent", "Local PDF", "Receipt after explicit confirmation");

    const traffic = Arr.drop(network.traffic, start);
    const id = yield* checkLocalTraffic(traffic, v1.byteLength);

    const { review } = yield* Effect.flatMap(ws.routes.get(id), (response) =>
      parsed(response, ReviewAnswer),
    );

    yield* check(
      review.source === "local" &&
        review.fileSha256 === sha256(v1) &&
        review.pageCount === 36 &&
        Arr.join(Arr.map(review.received, String), ",") === "6,8",
      "local review metadata",
    );

    const answer = yield* evidence.call(ws.agent, "manual_annotations", {
      sessionId: review.sessionId,
      includePageImages: true,
    });

    const notes = yield* decodeJson(answer.text, ReviewedNotes);

    yield* check(
      answer.pageImages.length === 2 &&
        Arr.join(
          Arr.map(notes.annotations, (note) => String(note.review?.page)),
          ",",
        ) === "6,8",
      "agent received only pages 7 and 9",
    );

    return { beforeConsent, traffic, pages: review.received };
  });

const picker = (ws: Workspace, evidence: ReviewEvidence, pdf: Uint8Array) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const link = yield* linkFor(ws.agent, { title, projectKey: "guide" });
    const { url } = link.picker;
    const page = yield* request(url);
    const html = new TextDecoder().decode(page.bytes);

    yield* check(
      page.status === 200 && url === link.upload.url && Str.includes(link.expiresAt)(html),
      "picker URL and deadline",
    );
    yield* fs.writeFileString(path.join(evidence.dir, "picker.html"), html);

    const form = new FormData();

    form.set(
      "file",
      new Blob([new Uint8Array(pdf)], { type: "application/pdf" }),
      "Field-guide-v1.pdf",
    );

    const sent = yield* request(url, { method: "POST", body: form });
    const reused = yield* request(url, { method: "POST", body: form });

    yield* check(
      sent.status === 201 && Str.includes("<h1>Sent</h1>")(new TextDecoder().decode(sent.bytes)),
      "picker accepted multipart",
    );
    yield* check(
      reused.status === 401 && Str.includes("already used")(new TextDecoder().decode(reused.bytes)),
      "picker refused reuse",
    );
    yield* fs.writeFile(path.join(evidence.dir, "sent.html"), sent.bytes);
    yield* fs.writeFile(path.join(evidence.dir, "reused.html"), reused.bytes);

    return { get: page.status, post: sent.status, reuse: reused.status };
  });

const hashes = (device: SupernoteDevice, path: string) =>
  Effect.gen(function* () {
    const pdf = yield* device.sha256(path);
    const mark = yield* device.sha256(markSidecarPathFor(path));

    return { pdf, mark };
  });

const markThreshold = (device: SupernoteDevice, evidence: ReviewEvidence, path: string) =>
  Effect.gen(function* () {
    yield* device.goToPage(1);
    yield* device.writeOn(1, [circle]);

    const marked = yield* device.renderPagePng(path, 1, true);
    const { width, height } = decodePng(marked);

    yield* check(width === 1324 && height === 1872, "fitted Nomad page 2");
    yield* evidence.png("circle", marked, "Page 2 on Nomad", {
      kind: "device-render",
      proves: "Circle around 75% threshold before sending",
    });
  });

const roundTrip = (evidence: ReviewEvidence, v1: Uint8Array, v2: Uint8Array, legacy: boolean) =>
  Effect.gen(function* () {
    evidence.setScene(legacy ? "legacy" : "current");

    const ws = yield* connect(legacy);
    const { device } = ws;
    const first = yield* upload(ws, v1);
    const path = yield* open(ws, evidence, first);

    yield* markThreshold(device, evidence, path);

    const before = yield* hashes(device, path);

    yield* send(ws, evidence, legacy);

    const feedback = yield* readReview(ws, evidence, first, legacy);
    const { reviewId } = feedback;

    const clarification = {
      question: "Should I move the label or change the 75% rule?",
      answer: "Centre the label and keep the rule.",
    };

    const next = yield* upload(ws, v2, { documentId: first.documentId, reviewId });

    const { review } = yield* Effect.flatMap(ws.routes.get(reviewId), (response) =>
      parsed(response, ReviewAnswer),
    );

    yield* check(review.resolvedRevision === 2, "v2 resolves this review");

    const secondPath = yield* open(ws, evidence, next);
    const after = yield* hashes(device, path);

    yield* check(
      secondPath !== path && before.pdf === after.pdf && before.mark === after.mark,
      "v1 PDF and ink survived v2",
    );

    const revised = yield* device.renderPagePng(secondPath, 1, false);

    yield* evidence.png("v2", revised, "Page 2 of v2", {
      kind: "device-render",
      proves: "Revised label on a separate PDF",
    });

    const original = yield* ws.get(
      `/v1/device/documents/${first.documentId}/revisions/1/original.pdf`,
    );

    yield* check(
      original.status === 200 && Buffer.from(original.bytes).equals(v1),
      "v1 download byte-identical after v2",
    );

    const result = {
      first,
      next,
      feedback,
      before,
      after,
      clarification,
      resolvedRevision: review.resolvedRevision,
      originalDownloadIdentical: true,
      reviewStates: legacy ? ["Queued on this device", "Sending", "Sent"] : ["Sending", "Sent"],
      separateFiles: secondPath !== path,
      v1Preserved: before.pdf === after.pdf && before.mark === after.mark,
    };

    const extra = legacy
      ? {}
      : {
          local: yield* localReview(ws, evidence, v1),
          browser: yield* picker(ws, evidence, v1),
        };

    yield* check(
      Arr.some(ws.network.traffic, (r) => r.path === "/v1/pair") &&
        Arr.some(ws.network.traffic, (r) => Str.startsWith("/v1/device/")(r.path)) &&
        Arr.every(ws.network.traffic, (r) => r.version === "0.1.0-alpha.5"),
      "pairing and every tablet request report the alpha.5 plugin version",
    );

    return { ...result, ...extra };
  }).pipe(Effect.scoped);

const run = Effect.gen(function* () {
  const [first, second, dir] = Arr.drop(process.argv, 2);

  if (first === undefined || second === undefined || dir === undefined)
    return yield* fail("Usage: simulate:pdf-first v1.pdf v2.pdf evidence-dir");

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const v1 = yield* fs.readFile(first);
  const v2 = yield* fs.readFile(second);
  const evidence = new ReviewEvidence(dir);

  const current = yield* roundTrip(evidence, v1, v2, false);
  const legacy = yield* roundTrip(evidence, v1, v2, true);

  const assertions = { current, legacy };

  yield* evidence.finish(assertions);

  const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json, { space: 2 }))(
    assertions,
  );

  yield* fs.writeFileString(path.join(dir, "assertions.json"), encoded);

  const files = yield* fs.readDirectory(dir);

  yield* fs.writeFileString(
    path.join(dir, "README.md"),
    Arr.join(
      [
        "# Synthetic Field guide",
        "",
        "Current uses signed ink. Legacy replays unsigned ink and starts offline. UI captures are React wireframes.",
        "",
        "- README.md — Evidence inventory",
        ...Arr.map(
          Arr.filter(files, (name) => name !== "README.md"),
          (name) => `- ${name}`,
        ),
        "",
      ],
      "\n",
    ),
  );

  yield* Console.log(
    `36 pages · red pixels ${current.feedback.mcp.red} current, ${legacy.feedback.mcp.red} legacy · ${dir}`,
  );
});

run.pipe(
  Effect.scoped,
  Effect.provide(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
  NodeRuntime.runMain,
);
