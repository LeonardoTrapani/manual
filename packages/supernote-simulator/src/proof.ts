/**
 * Proof writer for `pnpm simulate`: emits step PNGs, deterministic `timeline.json`
 * (deterministic except ids and times), and one self-contained `index.html`.
 */

import { Effect, FileSystem, Path, pipe, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

export const PROOF_HEADING =
  "Simulated Supernote. Real plugin, Worker, storage and MCP client. Scripted agent.";

export interface ProofStep {
  readonly step: number;
  readonly id: string;
  readonly title: string;
  readonly actor:
    | "tablet"
    | "tablet-2"
    | "workspace-b"
    | "agent"
    | "agent-2"
    | "network"
    | "operator";
  readonly summary: string;
  readonly imageFile?: string;
  readonly assertions: ReadonlyArray<string>;
}

export interface ProofTimeline {
  readonly heading: string;
  readonly generatedAt: string;
  readonly stepCount: number;
  readonly steps: ReadonlyArray<ProofStep>;
}

export class ProofError extends Schema.TaggedError<ProofError, { readonly brand: unique symbol }>()(
  "ProofError",
  {
    message: Schema.String,
  },
) {}

const TimelineJson = Schema.fromJsonString(
  Schema.Struct({
    heading: Schema.String,
    generatedAt: Schema.String,
    stepCount: Schema.Finite,
    steps: Schema.Array(
      Schema.Struct({
        step: Schema.Finite,
        id: Schema.String,
        title: Schema.String,
        actor: Schema.String,
        summary: Schema.String,
        imageFile: Schema.optionalKey(Schema.String),
        assertions: Schema.Array(Schema.String),
      }),
    ),
  }),
);

function escapeHtml(text: string): string {
  return pipe(
    text,
    Str.replaceAll("&", "&amp;"),
    Str.replaceAll("<", "&lt;"),
    Str.replaceAll(">", "&gt;"),
    Str.replaceAll('"', "&quot;"),
  );
}

interface RecordedFrame {
  readonly step: ProofStep;
  readonly pngBytes?: Uint8Array;
}

export class ProofRecorder {
  private readonly frames: Array<RecordedFrame> = [];

  record(entry: {
    readonly id: string;
    readonly title: string;
    readonly actor: ProofStep["actor"];
    readonly summary: string;
    readonly imageFile?: string;
    readonly pngBytes?: Uint8Array;
    readonly assertions: ReadonlyArray<string>;
  }): ProofStep {
    const stepNumber = this.frames.length + 1;

    const step: ProofStep =
      entry.imageFile === undefined
        ? {
            step: stepNumber,
            id: entry.id,
            title: entry.title,
            actor: entry.actor,
            summary: entry.summary,
            assertions: entry.assertions,
          }
        : {
            step: stepNumber,
            id: entry.id,
            title: entry.title,
            actor: entry.actor,
            summary: entry.summary,
            imageFile: entry.imageFile,
            assertions: entry.assertions,
          };

    this.frames.push(entry.pngBytes === undefined ? { step } : { step, pngBytes: entry.pngBytes });

    return step;
  }

  steps(): ReadonlyArray<ProofStep> {
    return Arr.map(this.frames, (f) => f.step);
  }

  writeTo(
    outputDir: string,
    generatedAt: string,
  ): Effect.Effect<
    {
      readonly outputDir: string;
      readonly timelinePath: string;
      readonly indexHtmlPath: string;
      readonly imagePaths: ReadonlyArray<string>;
      readonly timeline: ProofTimeline;
    },
    ProofError,
    FileSystem.FileSystem | Path.Path
  > {
    const { frames } = this;

    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      yield* fs.makeDirectory(outputDir, { recursive: true });

      const writtenImages = yield* Effect.forEach(
        frames,
        (frame) =>
          Effect.gen(function* () {
            if (frame.step.imageFile === undefined || frame.pngBytes === undefined) {
              return [];
            }

            const imgPath = path.join(outputDir, frame.step.imageFile);
            yield* fs.writeFile(imgPath, frame.pngBytes);

            return [imgPath];
          }),
        { concurrency: 1 },
      );

      const timeline: ProofTimeline = {
        heading: PROOF_HEADING,
        generatedAt,
        stepCount: frames.length,
        steps: Arr.map(frames, (f) => f.step),
      };

      const encoded = yield* Schema.encodeEffect(TimelineJson)(timeline);
      const timelinePath = path.join(outputDir, "timeline.json");
      yield* fs.writeFileString(timelinePath, `${encoded}\n`);

      const html = renderSelfContainedHtml(frames, timeline);
      const indexHtmlPath = path.join(outputDir, "index.html");
      yield* fs.writeFileString(indexHtmlPath, html);

      return {
        outputDir,
        timelinePath,
        indexHtmlPath,
        imagePaths: Arr.flatten(writtenImages),
        timeline,
      };
    }).pipe(Effect.mapError((cause) => ProofError.make({ message: String(cause) })));
  }
}

function renderCardHtml(frame: RecordedFrame): string {
  const { step, pngBytes } = frame;
  const num = Str.padStart(2, "0")(String(step.step));

  const imgBlock =
    pngBytes !== undefined && step.imageFile !== undefined
      ? `<figure class="frame"><img src="data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}" alt="${escapeHtml(step.title)}" loading="lazy" /><figcaption>${escapeHtml(step.imageFile)}</figcaption></figure>`
      : "";

  const checks = Arr.join(
    Arr.map(step.assertions, (a) => `<li>${escapeHtml(a)}</li>`),
    "",
  );

  return Arr.join(
    [
      `<article class="card" id="${escapeHtml(step.id)}">`,
      `<header class="card-head">`,
      `<span class="step-num">${num}</span>`,
      `<span class="actor actor-${escapeHtml(step.actor)}">${escapeHtml(step.actor)}</span>`,
      `<h2>${escapeHtml(step.title)}</h2>`,
      `</header>`,
      `<p class="summary">${escapeHtml(step.summary)}</p>`,
      imgBlock,
      checks.length > 0 ? `<ul class="checks">${checks}</ul>` : "",
      `</article>`,
    ],
    "\n",
  );
}

function renderSelfContainedHtml(
  frames: ReadonlyArray<RecordedFrame>,
  timeline: ProofTimeline,
): string {
  const cards = Arr.join(Arr.map(frames, renderCardHtml), "\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(timeline.heading)}</title>
<style>
  :root { color-scheme: light; --bg: #f6f5f1; --card: #ffffff; --ink: #131313; --muted: #5a5a56; --border: #1e1e1c; --hair: #d8d5cc; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 32px 20px 64px; background: var(--bg); color: var(--ink); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.5; }
  main { max-width: 960px; margin: 0 auto; }
  .hero { border-bottom: 2px solid var(--border); padding-bottom: 18px; margin-bottom: 28px; }
  .hero h1 { font-size: 24px; line-height: 1.25; margin: 0 0 8px; letter-spacing: -0.01em; }
  .meta { font-size: 13px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 16px; }
  .card { background: var(--card); border: 1.5px solid var(--border); border-radius: 10px; padding: 20px; margin-bottom: 20px; }
  .card-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 8px; }
  .step-num { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; font-weight: 700; background: var(--ink); color: #fff; padding: 2px 8px; border-radius: 999px; }
  .actor { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; border: 1px solid var(--border); padding: 2px 8px; border-radius: 999px; }
  .card-head h2 { margin: 0; font-size: 18px; }
  .summary { margin: 0 0 14px; color: #2a2a28; }
  .frame { margin: 12px 0 14px; padding: 12px; background: #fbfaf7; border: 1px solid var(--hair); border-radius: 8px; text-align: center; }
  .frame img { max-width: 100%; height: auto; max-height: 680px; border: 1px solid #c9c6bd; background: #fff; }
  .frame figcaption { margin-top: 8px; font-size: 12px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .checks { margin: 0; padding-left: 20px; font-size: 14px; color: #222; }
  .checks li { margin: 4px 0; }
</style>
</head>
<body>
<main>
  <header class="hero">
    <h1>${escapeHtml(timeline.heading)}</h1>
    <div class="meta">
      <span>Steps: ${timeline.stepCount}</span>
      <span>Generated: ${escapeHtml(timeline.generatedAt)}</span>
    </div>
  </header>
  ${cards}
</main>
</body>
</html>
`;
}
