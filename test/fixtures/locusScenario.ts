import * as Arr from "effect/Array";
import type { Figure } from "../../src/core/document.ts";
import { MARGIN } from "../../src/render/render.ts";
import { deviceGet, sendPrompt, tool, type Harness } from "../helpers.ts";
import { decodePng, isDark, type GrayImage } from "./pngDecode.ts";
import { locusWireframePng, moveTotalUpArrowPng } from "./synth.ts";

/** One drawn element of a figure. */
type Mark = Figure["shapes"][number];

/**
 * The two-round Locus scenario with synthetic inputs and no text at all:
 *  1. a hand-drawn wireframe on a blank page (no `text`) starts a thread; the
 *     agent answers with a section whose `figure` is an editable mockup with
 *     the Total box at the bottom;
 *  2. a lasso arrow pointing up (no `text`) on that section wakes the same
 *     thread; the agent moves the Total box to the top in revision 2.
 * Shared by test/figure-flow.test.ts and scripts/export-proof.ts.
 */

const FIG_W = 600;

const FIG_H = 900;

const BOX_X = 40;

const BOX_W = 520;

const ROWS = [
  ["Coffee", "3.20"],
  ["Train", "12.00"],
  ["Lunch", "9.50"],
];

const rows = (top: number): Array<Mark> =>
  Arr.flatMap(ROWS, ([label, amount], i): Array<Mark> => [
    {
      type: "rect",
      id: `row-${i + 1}`,
      x: BOX_X,
      y: top + i * 110,
      width: BOX_W,
      height: 90,
      stroke: "black",
      strokeWidth: 3,
    },
    { type: "text", x: 70, y: top + i * 110 + 58, text: label!, size: 32 },
    { type: "text", x: 530, y: top + i * 110 + 58, text: amount!, size: 32, anchor: "end" },
  ]);

const total = (top: number): Array<Mark> => [
  {
    type: "rect",
    id: "total",
    x: BOX_X,
    y: top,
    width: BOX_W,
    height: 120,
    fill: "black",
    stroke: "black",
    strokeWidth: 3,
  },
  {
    type: "text",
    id: "total-label",
    x: 300,
    y: top + 76,
    text: "Total 24.70",
    size: 40,
    weight: "bold",
    anchor: "middle",
    fill: "white",
  },
];

const chrome: Array<Mark> = [
  {
    type: "rect",
    id: "phone",
    x: 10,
    y: 10,
    width: 580,
    height: 880,
    radius: 30,
    stroke: "black",
    strokeWidth: 4,
  },
  {
    type: "rect",
    id: "header",
    x: BOX_X,
    y: 40,
    width: BOX_W,
    height: 90,
    stroke: "black",
    strokeWidth: 3,
  },
  { type: "text", x: 300, y: 100, text: "Locus", size: 40, weight: "bold", anchor: "middle" },
];

/**
 * Revision 1: what the agent drew from the wireframe. No caption: the section
 * body already says it, and a caption under the figure would only repeat it and
 * take room from the space left for handwritten notes.
 */
export const figureTotalAtBottom: Figure = {
  width: FIG_W,
  height: FIG_H,
  shapes: [...chrome, ...rows(160), ...total(740)],
};

/** Revision 2: the arrow on the Total box means "move it to the top". */
export const figureTotalAtTop: Figure = {
  width: FIG_W,
  height: FIG_H,
  shapes: [...chrome, ...total(160), ...rows(310)],
};

export interface TotalPosition {
  /** Vertical extent of the phone frame in the rendered PNG. */
  readonly frameTop: number;
  readonly frameBottom: number;
  /** Rows of the solid Total box. */
  readonly boxTop: number;
  readonly boxBottom: number;
  /** Box centre within the frame: 0 = top, 1 = bottom. */
  readonly relative: number;
}

const longestRun = (flags: boolean[]) => {
  let best = { start: -1, end: -1 };
  let start = -1;
  flags.forEach((f, i) => {
    if (f && start < 0) start = i;

    if ((!f || i === flags.length - 1) && start >= 0) {
      const end = f ? i : i - 1;

      if (end - start > best.end - best.start) best = { start, end };
      start = -1;
    }
  });

  return best;
};

/**
 * Finds the phone frame (the longest dark run in the column of its left edge)
 * and the solid Total box (the longest run of rows that are solid black across
 * the box's left margin, clear of its centred label) in a rendered section.
 */
export const measureTotal = (png: Uint8Array): TotalPosition => {
  const img: GrayImage = decodePng(png);
  const frameX = MARGIN + 10;

  const column = Array.from(
    { length: img.height },
    (_, y) => isDark(img, frameX, y) || isDark(img, frameX + 1, y),
  );

  const frame = longestRun(column);
  const x0 = MARGIN + BOX_X + 6;
  const x1 = MARGIN + 120;

  const solid = Array.from({ length: img.height }, (_, y) => {
    let dark = 0;

    for (let x = x0; x < x1; x++) if (isDark(img, x, y)) dark++;

    return dark / (x1 - x0) > 0.95;
  });

  const box = longestRun(solid);

  return {
    frameTop: frame.start,
    frameBottom: frame.end,
    boxTop: box.start,
    boxBottom: box.end,
    relative: ((box.start + box.end) / 2 - frame.start) / (frame.end - frame.start),
  };
};

export interface ScenarioResult {
  readonly sessionId: string;
  readonly documentId: string;
  readonly wireframe: Buffer;
  readonly arrow: Buffer;
  readonly round1AnnotationId: string;
  readonly round2AnnotationId: string;
  /** What the agent saw as the target of the arrow note. */
  readonly round2Target: any;
  readonly rev1Png: Uint8Array;
  readonly rev2Png: Uint8Array;
  readonly rev1PngAfter: Uint8Array;
}

export const runLocusScenario = async (h: Harness): Promise<ScenarioResult> => {
  const wireframe = locusWireframePng();
  const arrow = moveTotalUpArrowPng();

  // Round 1: blank page, wireframe only.
  const r1 = await sendPrompt(
    h,
    {
      clientId: "proof-0001-wireframe",
      kind: "page",
      target: { pageKey: "pk_proof_note_p1", projectKey: "locus" },
      page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
    },
    wireframe,
    { page: wireframe },
  );

  if (r1.status !== 202) throw new Error(`round 1 upload failed: ${JSON.stringify(r1.body)}`);
  const sessionId = r1.body.prompt.sessionId as string;
  await h.app.dispatcher.runOnce();

  const a1 = await tool(h, "manual_annotations", { sessionId, includePageImages: true });
  const ann1 = a1.data.annotations[0];

  if (!ann1 || ann1.text !== null) throw new Error("round 1: expected one annotation without text");

  const pub = await tool(h, "manual_publish", {
    sessionId,
    title: "Locus: expenses screen",
    resolves: [ann1.id],
    sections: [
      {
        id: "screen",
        title: "Expenses screen",
        body: "Header, three expenses, Total at the bottom.",
        figure: figureTotalAtBottom,
      },
      { id: "sketch", title: "Your sketch", body: `![Wireframe as drawn](annotation:${ann1.id})` },
    ],
  });

  if (pub.result.isError) throw new Error(`publish failed: ${JSON.stringify(pub.data)}`);
  const documentId = pub.data.documentId as string;

  const rev1Png = (
    await deviceGet(h, `/v1/device/documents/${documentId}/revisions/1/sections/screen.png`)
  ).body as Uint8Array;

  // Round 2: lasso arrow on the screen section, no text; the thread finished round 1.
  h.t3.write((s) => {
    for (const t of Object.values(s.threads)) t.status = "completed";
  });

  const r2 = await sendPrompt(
    h,
    {
      clientId: "proof-0002-arrow",
      kind: "lasso",
      target: { pageKey: "pk_proof_doc_screen", documentId, revision: 1, sectionId: "screen" },
      page: { fileKind: "NOTE", page: 2, width: 1404, height: 1872 },
      rect: { x: 120, y: 1150, width: 400, height: 520 },
    },
    arrow,
  );

  if (r2.status !== 202) throw new Error(`round 2 upload failed: ${JSON.stringify(r2.body)}`);
  await h.app.dispatcher.runOnce();
  const a2 = await tool(h, "manual_annotations", { sessionId, includePageImages: true });
  const ann2 = a2.data.annotations[0];
  const current = (await tool(h, "manual_list", { documentId })).data;

  const sections = current.source.sections.map((s: { id: string }) =>
    s.id === "screen"
      ? {
          ...s,
          body: "Total pinned under the header, then the expenses.",
          figure: figureTotalAtTop,
        }
      : s,
  );

  const upd = await tool(h, "manual_update", {
    documentId,
    baseRevision: current.latestRevision,
    sections,
    resolves: [ann2.id],
    note: "Move Total to the top",
  });

  if (upd.data.status !== "updated") throw new Error(`update failed: ${JSON.stringify(upd.data)}`);

  const rev2Png = (
    await deviceGet(h, `/v1/device/documents/${documentId}/revisions/2/sections/screen.png`)
  ).body as Uint8Array;

  const rev1PngAfter = (
    await deviceGet(h, `/v1/device/documents/${documentId}/revisions/1/sections/screen.png`)
  ).body as Uint8Array;

  return {
    sessionId,
    documentId,
    wireframe,
    arrow,
    round1AnnotationId: ann1.id,
    round2AnnotationId: ann2.id,
    round2Target: ann2.target,
    rev1Png,
    rev2Png,
    rev1PngAfter,
  };
};
