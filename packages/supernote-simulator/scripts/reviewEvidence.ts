/**
 * Evidence of the whole-plan review scenarios: device-rendered PDF pages (pdf.js), visible plugin
 * UI wireframes, toolbar schematics, and the agent's MCP transcript, written outside the repository.
 */

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Deferred, Effect, FileSystem, Path, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";
import * as Str from "effect/String";

import type { SupernoteDevice } from "../src/device.ts";
import type { NetworkController } from "../src/network.ts";
import { renderToolbarSchematicPng, renderUiPng } from "../src/uiCapture.ts";

export class ReviewScenarioError extends Schema.TaggedError<
  ReviewScenarioError,
  { readonly brand: unique symbol }
>()("ReviewScenarioError", {
  message: Schema.String,
}) {}

export const fail = (message: string) => Effect.fail(ReviewScenarioError.make({ message }));

export const check = (condition: boolean, message: string) =>
  condition ? Effect.void : fail(message);

const isScenarioError = Schema.is(ReviewScenarioError);

export const toScenarioError = (cause: unknown): ReviewScenarioError =>
  isScenarioError(cause) ? cause : ReviewScenarioError.make({ message: String(cause) });

const Json = Schema.fromJsonString(Schema.Json);

const ToolText = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });

const ToolImage = Schema.Struct({
  type: Schema.Literal("image"),
  data: Schema.String,
  mimeType: Schema.String,
});

const ToolResult = Schema.Struct({
  isError: Schema.optional(Schema.Boolean),
  content: Schema.Array(Schema.Union([ToolText, ToolImage, Schema.Unknown])),
});

export interface ToolAnswer {
  readonly isError: boolean;
  /** The first text part: the JSON answer. */
  readonly text: string;
  /** Every text part, such as the warning about an unfinished review. */
  readonly texts: ReadonlyArray<string>;
  /** Every image, in the order sent. */
  readonly images: ReadonlyArray<Uint8Array>;
  /** The page images: every image but the handwriting details, in the order sent. */
  readonly pageImages: ReadonlyArray<Uint8Array>;
  /** The black-on-white handwriting details, each sent right after its page image. */
  readonly detailImages: ReadonlyArray<Uint8Array>;
}

/** The label Manual puts before an image of handwriting alone (src/mcp/server.ts). */
const DETAIL_LABEL = "Handwriting detail of ";

const TranscriptEntry = Schema.Struct({
  n: Schema.Finite,
  scene: Schema.String,
  tool: Schema.String,
  arguments: Schema.Json,
  isError: Schema.Boolean,
  text: Schema.String,
  images: Schema.Array(Schema.Struct({ file: Schema.String, bytes: Schema.Finite })),
});

type TranscriptEntry = typeof TranscriptEntry.Type;

export type CaptureKind = "device-render" | "wireframe" | "schematic";

const CaptureKindSchema = Schema.Literals(["device-render", "wireframe", "schematic"]);

const Capture = Schema.Struct({
  file: Schema.String,
  scene: Schema.String,
  caption: Schema.String,
  proves: Schema.String,
  kind: CaptureKindSchema,
});

type Capture = typeof Capture.Type;

const TranscriptJson = TranscriptEntry.pipe(Schema.Array, Schema.fromJsonString);

const IndexJson = Schema.fromJsonString(
  Schema.Struct({ captures: Schema.Array(Capture), result: Schema.Json }),
);

/** Collects PNGs and the agent transcript; `dir` is created on the first write. */
export class ReviewEvidence {
  readonly dir: string;
  private readonly captures: Array<Capture> = [];
  private readonly transcript: Array<TranscriptEntry> = [];
  private scene = "setup";
  private counter = 0;

  constructor(dir: string) {
    this.dir = dir;
  }

  setScene(scene: string): void {
    this.scene = scene;
  }

  /** Writes a PNG under a numbered name and records its kind and proof statement in `index.json`. */
  png(
    name: string,
    bytes: Uint8Array,
    caption: string,
    meta: { readonly kind: CaptureKind; readonly proves: string },
  ) {
    this.counter += 1;
    const file = `${Str.padStart(3, "0")(String(this.counter))}-${this.scene}-${name}.png`;

    const capture: Capture = {
      file,
      scene: this.scene,
      caption,
      proves: meta.proves,
      kind: meta.kind,
    };

    const { dir } = this;

    this.captures.push(capture);

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      yield* fs.makeDirectory(dir, { recursive: true });
      yield* fs.writeFile(path.join(dir, file), bytes);

      return file;
    }).pipe(Effect.mapError(toScenarioError));
  }

  /**
   * Draws the plugin's currently visible React tree as a wireframe PNG.
   * Refuses to capture when the plugin view is closed: closed overlays are never valid evidence.
   */
  ui(device: SupernoteDevice, name: string, caption: string, proves: string) {
    if (!device.core.isPluginViewVisible()) {
      return fail(
        `Refusing to capture closed plugin view for "${this.scene}/${name}": open the plugin view or capture the device PDF render instead`,
      );
    }

    const bytes = renderUiPng(device.ui, { title: `${device.name} · ${caption}` });

    return this.png(`ui-${name}`, bytes, caption, { kind: "wireframe", proves });
  }

  /** Draws a clearly labelled schematic of the simulator's visible DOC toolbar buttons. */
  toolbarSchematic(params: {
    readonly device: SupernoteDevice;
    readonly name: string;
    readonly caption: string;
    readonly proves: string;
    readonly pressedButtonId: number;
    readonly totalPages: number;
  }) {
    const { device } = params;
    const current = device.currentFile();
    const parts = Str.split("/")(current.filePath);
    const fileName = parts[parts.length - 1] ?? current.filePath;
    const buttons = Arr.map(device.visibleButtons(1), ({ id, name }) => ({ id, name }));

    const bytes = renderToolbarSchematicPng({
      deviceName: device.name,
      fileName,
      pageNumber: current.page + 1,
      totalPages: params.totalPages,
      buttons,
      pressedButtonId: params.pressedButtonId,
    });

    return this.png(`schematic-${params.name}`, bytes, params.caption, {
      kind: "schematic",
      proves: params.proves,
    });
  }

  /** Calls an MCP tool as the agent and records the call and its full answer. */
  call(client: Client, tool: string, args: Readonly<Record<string, Schema.Json>>) {
    const entryNumber = this.transcript.length + 1;
    const { scene } = this;
    const record = (entry: TranscriptEntry) => this.transcript.push(entry);

    const writeImage = (name: string, bytes: Uint8Array, imageIndex: number) =>
      this.png(name, bytes, name, {
        kind: "device-render",
        proves: `Annotated page image #${imageIndex} delivered to the agent via ${tool}`,
      });

    return Effect.gen(function* () {
      const raw = yield* Effect.tryPromise({
        try: () => client.callTool({ name: tool, arguments: args }),
        catch: (cause) => ReviewScenarioError.make({ message: `MCP ${tool}: ${String(cause)}` }),
      });

      const result = yield* Schema.decodeUnknownEffect(ToolResult)(raw).pipe(
        Effect.mapError(toScenarioError),
      );

      const texts = Arr.map(Arr.filter(result.content, Schema.is(ToolText)), (item) => item.text);

      // Each image follows its label: a handwriting detail's names it as one.
      const labelled = Arr.filterMap(result.content, (item, index) => {
        const before = result.content[index - 1];
        const label = Schema.is(ToolText)(before) ? before.text : "";

        return Schema.is(ToolImage)(item)
          ? Result.succeed({
              bytes: Buffer.from(item.data, "base64"),
              isDetail: Str.startsWith(DETAIL_LABEL)(label),
            })
          : Result.failVoid;
      });

      const images = Arr.map(labelled, ({ bytes }) => bytes);

      const pageImages = Arr.map(
        Arr.filter(labelled, ({ isDetail }) => !isDetail),
        ({ bytes }) => bytes,
      );

      const detailImages = Arr.map(
        Arr.filter(labelled, ({ isDetail }) => isDetail),
        ({ bytes }) => bytes,
      );

      const files = yield* Effect.forEach(
        images,
        (bytes, index) =>
          Effect.map(
            writeImage(`mcp-${entryNumber}-${tool}-image-${index + 1}`, bytes, index + 1),
            (file) => ({
              file,
              bytes: bytes.byteLength,
            }),
          ),
        { concurrency: 1 },
      );

      const text = Arr.join(texts, "\n");

      record({
        n: entryNumber,
        scene,
        tool,
        arguments: args,
        isError: result.isError === true,
        text,
        images: files,
      });

      return {
        isError: result.isError === true,
        text: texts[0] ?? "",
        texts,
        images,
        pageImages,
        detailImages,
      } satisfies ToolAnswer;
    });
  }

  /** Writes `mcp-transcript.json`, `mcp-transcript.md` and `index.json`. */
  finish(result: Schema.Json) {
    const { dir, transcript, captures } = this;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      yield* fs.makeDirectory(dir, { recursive: true });

      const encodedTranscript = yield* Schema.encodeEffect(TranscriptJson)(transcript);

      const argumentTexts = yield* Effect.forEach(
        transcript,
        (entry) => Schema.encodeEffect(Json)(entry.arguments),
        { concurrency: 1 },
      );

      yield* fs.writeFileString(path.join(dir, "mcp-transcript.json"), encodedTranscript);

      const markdown = Arr.join(
        Arr.map(transcript, (entry, index) =>
          Arr.join(
            [
              `## ${entry.n}. ${entry.tool} (${entry.scene})${entry.isError ? " — error" : ""}`,
              "",
              "Arguments:",
              "",
              "```json",
              argumentTexts[index] ?? "",
              "```",
              "",
              "Answer text:",
              "",
              "```",
              entry.text,
              "```",
              "",
              ...Arr.map(entry.images, (image) => `- image: ${image.file} (${image.bytes} bytes)`),
              "",
            ],
            "\n",
          ),
        ),
        "\n",
      );

      yield* fs.writeFileString(
        path.join(dir, "mcp-transcript.md"),
        `# Agent MCP transcript\n\n${markdown}`,
      );

      const index = yield* Schema.encodeEffect(IndexJson)({ captures, result });

      yield* fs.writeFileString(path.join(dir, "index.json"), index);
    }).pipe(Effect.mapError(toScenarioError));
  }
}

/**
 * Holds the next request matching `pathMatch` at the network until the UI was captured, so the
 * capture shows the plugin while that request is in flight.
 */
export const captureWhileHeld = <A, E, R>(params: {
  readonly network: NetworkController;
  readonly device: SupernoteDevice;
  readonly evidence: ReviewEvidence;
  readonly pathMatch: string;
  readonly name: string;
  readonly caption: string;
  readonly proves: string;
  readonly action: Effect.Effect<A, E, R>;
}) =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    let held = false;

    params.network.addFault({
      kind: "gate",
      pathMatch: params.pathMatch,
      method: "POST",
      gate,
      remaining: 1,
      onHeld: () => {
        held = true;
      },
    });

    const result = yield* params.action;

    yield* params.device.waitFor(() => held, { label: `request ${params.pathMatch} held` });

    if (params.device.core.isPluginViewVisible()) {
      yield* params.evidence.ui(params.device, params.name, params.caption, params.proves);
    } else {
      const page = yield* params.device.renderPagePng();

      yield* params.evidence.png(params.name, page, params.caption, {
        kind: "device-render",
        proves: params.proves,
      });
    }

    yield* Deferred.succeed(gate, undefined);

    return result;
  });
