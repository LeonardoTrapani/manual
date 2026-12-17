// A section of a serif document: Source Serif 4 for reading, DejaVu Sans Mono for code and for what
// the serif has no glyph for. Every measurement is in SERIF, in integer page pixels.

import { Predicate, Result } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { parseBody, type Block, type Figure } from "../core/document.ts";
import { imageBudget } from "./embeddedImages.ts";
import { escapeXml, figureSvg, labelsOf, onWhite, paint, type FigureLabel } from "./figure.ts";
import { MONO_FAMILY, SERIF_FAMILY } from "./fontFamilies.ts";
import type { LayoutOptions, SectionLayout, SectionRenderInput, TextRun } from "./render.ts";
import {
  textWidth,
  typeset,
  wrapCode,
  wrapProse,
  type FontFace,
  type TextStyle,
  type TypesetText,
} from "./serifMetrics.ts";

/** How one kind of text is set. Of two neighbouring gaps (`before`, `after`) only the larger counts. */
interface Element extends TextStyle {
  readonly leading: number;
  readonly before: number;
  readonly after: number;
  /** From the top of a line to its baseline. */
  readonly offset: number;
}

export const SERIF = {
  pageWidth: 1404,
  margin: 72,
  /** Prose, code and captions. What is left of the page is a margin to write in. */
  measure: 984,
  /** Titles, rules, figures and images. */
  fullMeasure: 1260,
  /** Kept free at the bottom of the longest section, for the truncation notice and the footer. */
  reserve: 260,
  titleRule: { width: 2, after: 24 },
  footerRule: { width: 1, before: 24 },
  /** Around a figure or an image. A caption brings its own gaps. */
  pictureGap: { before: 12, after: 24 },
  imageBorder: 2,
  list: { indent: 56, markerGap: 16, itemGap: 8 },
  elements: {
    docTitle: {
      size: 26,
      weight: "normal",
      face: "serif",
      leading: 36,
      before: 0,
      after: 10,
      offset: 28,
    },
    title: {
      size: 68,
      weight: "bold",
      face: "serif",
      leading: 82,
      before: 10,
      after: 22,
      offset: 64,
    },
    paragraph: {
      size: 36,
      weight: "normal",
      face: "serif",
      leading: 50,
      before: 0,
      after: 18,
      offset: 38,
    },
    heading1: {
      size: 48,
      weight: "bold",
      face: "serif",
      leading: 60,
      before: 32,
      after: 10,
      offset: 47,
    },
    heading2: {
      size: 42,
      weight: "bold",
      face: "serif",
      leading: 54,
      before: 28,
      after: 8,
      offset: 42,
    },
    heading3: {
      size: 38,
      weight: "bold",
      face: "serif",
      leading: 50,
      before: 24,
      after: 6,
      offset: 39,
    },
    caption: {
      size: 28,
      weight: "normal",
      face: "serif",
      leading: 38,
      before: 12,
      after: 24,
      offset: 29,
    },
    code: {
      size: 30,
      weight: "normal",
      face: "mono",
      leading: 44,
      before: 12,
      after: 22,
      offset: 33,
    },
    footer: {
      size: 22,
      weight: "normal",
      face: "serif",
      leading: 30,
      before: 15,
      after: 41,
      offset: 23,
    },
    notice: {
      size: 36,
      weight: "bold",
      face: "serif",
      leading: 50,
      before: 24,
      after: 0,
      offset: 38,
    },
  } satisfies Record<string, Element>,
  /** A label that names no size of its own. */
  labelSize: 32,
} as const;

const { elements } = SERIF;

const HEADINGS = { 1: elements.heading1, 2: elements.heading2, 3: elements.heading3 } as const;

const FAMILIES = { serif: SERIF_FAMILY, mono: MONO_FAMILY } as const satisfies Record<
  FontFace,
  string
>;

const coordinate = (value: number) => (Math.round(value * 100) / 100).toString();

/** One `<text>` per face, so resvg never has to look for a glyph by itself. */
const textSvg = (
  set: TypesetText,
  at: { readonly x: number; readonly baseline: number; readonly fill?: string },
  style: TextStyle,
): string =>
  Arr.join(
    Arr.map(
      set.pieces,
      ({ dx, face, text }) =>
        `<text x="${coordinate(at.x + dx)}" y="${coordinate(at.baseline)}" font-family="${FAMILIES[face]}" font-size="${style.size}" font-weight="${style.weight}"${at.fill === undefined ? "" : ` fill="${at.fill}"`} xml:space="preserve">${escapeXml(text)}</text>`,
    ),
    "",
  );

const labelStyle = (label: FigureLabel): TextStyle => ({
  size: label.size ?? SERIF.labelSize,
  weight: label.weight ?? "normal",
  face: "serif",
});

const composedLabel = (label: FigureLabel) => Str.normalize("NFC")(label.text);

/** How far left of its `x` a label starts, as a share of its width. */
const ANCHOR_SHARE = { start: 0, middle: 0.5, end: 1 } as const;

const labelSvg = (label: FigureLabel): string => {
  const style = labelStyle(label);
  const set = typeset(composedLabel(label), style);
  const x = label.x - set.width * ANCHOR_SHARE[label.anchor ?? "start"];

  return textSvg(set, { x, baseline: label.y, fill: paint(label.fill) }, style);
};

const labelRun = (label: FigureLabel, figureTop: number): TextRun => {
  const style = labelStyle(label);
  const text = composedLabel(label);
  const { segments, width } = typeset(text, style);

  return {
    x: SERIF.margin + label.x,
    y: figureTop + label.y,
    size: style.size,
    text,
    anchor: label.anchor ?? "start",
    width,
    segments,
  };
};

const markersOf = (block: Extract<Block, { readonly type: "list" }>) =>
  Arr.map(block.items, (_, index) => (block.ordered ? `${index + 1}.` : "•"));

/** The marker, then the item's first line at its indent: one run, so the PDF reads them as one line. */
const markedRun = (marker: string, line: string, indent: number, style: TextStyle) => {
  const width = textWidth(marker, style);
  const item = typeset(line, style);

  return {
    text: `${marker} ${line}`,
    width: indent + item.width,
    segments: [
      { dx: 0, width, text: marker },
      { dx: width, width: indent - width, text: " " },
      ...Arr.map(item.segments, (segment) => ({ ...segment, dx: indent + segment.dx })),
    ],
  };
};

export const layoutSerifSection = (
  input: SectionRenderInput,
  { href, limits }: LayoutOptions,
): SectionLayout => {
  const floor = limits.maxHeight - SERIF.reserve;
  const images = imageBudget(input, limits, SERIF.fullMeasure);
  const parts: Array<string> = [];
  const textRuns: Array<TextRun> = [];
  let y: number = SERIF.margin;
  let gap = 0;
  let truncated = false;
  let drawing = { top: 0, bottom: 0, svg: "" };

  /** Moves to the top of what comes next, below the larger of the two gaps. */
  const open = (before: number) => {
    y += Math.max(gap, before);
    gap = 0;
  };

  const rule = (width: number) =>
    parts.push(
      `<line x1="${SERIF.margin}" x2="${SERIF.margin + SERIF.fullMeasure}" y1="${y}" y2="${y}" stroke="#000" stroke-width="${width}"/>`,
    );

  const draw = (text: string, x: number, element: Element) => {
    const set = typeset(text, element);
    const baseline = y + element.offset;

    parts.push(textSvg(set, { x, baseline }, element));

    return { x, y: baseline, size: element.size, anchor: "start", text, ...set } as const;
  };

  const addRun = ({ anchor, segments, size, text, width, x, y: baseline }: Required<TextRun>) =>
    textRuns.push({ x, y: baseline, size, text, anchor, width, segments });

  /** Places one line at a time. Past the height limit nothing more is placed. */
  const fits = (height: number) => {
    if (y + height > floor) truncated = true;

    return !truncated;
  };

  const write = (lines: ReadonlyArray<string>, element: Element) => {
    open(element.before);

    for (const line of lines) {
      if (!fits(element.leading)) return;

      if (line !== "") addRun(draw(line, SERIF.margin, element));

      y += element.leading;
    }

    gap = element.after;
  };

  const writeProse = (text: string, element: Element, measure: number = SERIF.measure) =>
    write(wrapProse(text, measure, element), element);

  const writeList = (block: Extract<Block, { readonly type: "list" }>) => {
    const element = elements.paragraph;
    const markers = markersOf(block);

    const widest = Math.ceil(Math.max(...Arr.map(markers, (marker) => textWidth(marker, element))));

    const indent = Math.max(SERIF.list.indent, widest + SERIF.list.markerGap);

    open(element.before);

    for (const [index, item] of block.items.entries()) {
      if (index > 0) y += SERIF.list.itemGap;

      for (const [row, line] of wrapProse(item, SERIF.measure - indent, element).entries()) {
        if (!fits(element.leading)) return;

        const marker = row === 0 ? (markers[index] ?? "") : "";
        const run = draw(line, SERIF.margin + indent, element);

        if (marker === "") addRun(run);
        else {
          draw(marker, SERIF.margin, element);
          addRun({ ...run, x: SERIF.margin, ...markedRun(marker, line, indent, element) });
        }

        y += element.leading;
      }
    }

    gap = element.after;
  };

  const writeCaption = (caption: string) => {
    if (caption === "") gap = SERIF.pictureGap.after;
    else writeProse(caption, elements.caption);
  };

  const placeFigure = (figure: Figure) => {
    open(0);
    drawing = {
      top: y,
      bottom: y + figure.height,
      svg: figureSvg(onWhite(figure), { x: SERIF.margin, y, clipId: "fig" }, labelSvg),
    };

    textRuns.push(...Arr.map(labelsOf(figure), (label) => labelRun(label, drawing.top)));
    y += figure.height;
    writeCaption(figure.caption ?? "");
  };

  const placeImage = (annotationId: string, alt: string) => {
    const found = images.find(annotationId);

    if (Result.isFailure(found)) {
      writeProse(found.failure, elements.caption);

      return;
    }

    const { height, png, width } = found.success;

    open(SERIF.pictureGap.before);

    if (!fits(height)) return;

    images.spend(found.success);

    const box = `x="${SERIF.margin}" y="${y}" width="${coordinate(width)}" height="${coordinate(height)}"`;

    parts.push(
      `<image ${box} href="${escapeXml(href(annotationId, png))}"/>`,
      `<rect ${box} fill="none" stroke="#000" stroke-width="${SERIF.imageBorder}"/>`,
    );
    y += Math.ceil(height);
    writeCaption(alt);
  };

  const place = (block: Block) => {
    switch (block.type) {
      case "heading":
        writeProse(block.text, HEADINGS[block.level]);
        break;
      case "paragraph":
        writeProse(block.text, elements.paragraph);
        break;
      case "list":
        writeList(block);
        break;
      case "code":
        write(wrapCode(block.text, SERIF.measure, elements.code), elements.code);
        break;
      case "image":
        placeImage(block.annotationId, block.alt);
        break;
    }
  };

  writeProse(input.docTitle, elements.docTitle, SERIF.fullMeasure);
  writeProse(input.section.title || "(untitled section)", elements.title, SERIF.fullMeasure);
  open(0);
  rule(SERIF.titleRule.width);
  gap = SERIF.titleRule.after;

  if (Predicate.isNotNullish(input.section.figure)) placeFigure(input.section.figure);

  for (const block of parseBody(input.section.body)) {
    if (truncated) break;

    place(block);
  }

  if (truncated) {
    open(elements.notice.before);
    addRun(draw("… section truncated: too long for one render", SERIF.margin, elements.notice));
    y += elements.notice.leading;
  }

  open(SERIF.footerRule.before);
  rule(SERIF.footerRule.width);
  y += elements.footer.before;

  const footer = `${input.documentId} · rev ${input.revision} · ${input.section.id}`;

  for (const line of wrapProse(footer, SERIF.fullMeasure, elements.footer)) {
    addRun(draw(line, SERIF.margin, elements.footer));
    y += elements.footer.leading;
  }

  const height = Math.min(limits.maxHeight, y + elements.footer.after);
  const ground = `<rect width="${SERIF.pageWidth}" height="${height}" fill="#fff"/>`;
  const content = Arr.join(parts, "");

  // As in the mono layout: resvg aborts on a clipped group that is wholly outside what it draws.
  const band = (top: number, rows: number) => {
    const figure = drawing.bottom > top && drawing.top < top + rows ? drawing.svg : "";

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${SERIF.pageWidth}" height="${rows}" viewBox="0 ${top} ${SERIF.pageWidth} ${rows}">${ground}<g fill="#000">${figure}${content}</g></svg>`;
  };

  return {
    svg: band(0, height),
    width: SERIF.pageWidth,
    height,
    band,
    textRuns,
    truncated,
    embeddedImages: images.drawn(),
  };
};
