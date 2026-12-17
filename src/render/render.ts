import { Predicate, Result } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { Base64 } from "effect/encoding";
import {
  MAX_IMAGES_PER_SECTION,
  parseBody,
  type Section,
  type Typeface,
} from "../core/document.ts";
import { LIMITS } from "../protocol/device.ts";
import { imageBudget } from "./embeddedImages.ts";
import {
  escapeXml as esc,
  figureSvg,
  labelsOf,
  onWhite,
  paint,
  px,
  type FigureLabel,
} from "./figure.ts";
import { layoutSerifSection } from "./serif.ts";
import type { TextSegment } from "./serifMetrics.ts";

/** Nomad portrait width in pixels; height grows with the section. */
const PAGE_WIDTH = 1404;

export const MARGIN = 72;

const CHAR_EM = 0.6; // advance width of a monospace glyph, in em

/**
 * Hard caps checked while laying out, before anything is rasterized, so a
 * hostile or careless source cannot make one render arbitrarily expensive.
 */
export interface RenderLimits {
  readonly maxHeight: number;
  readonly maxImages: number;
  readonly maxEmbeddedPixels: number;
  readonly maxEmbeddedBytes: number;
  readonly maxImageHeight: number;
}

export const RENDER_LIMITS: RenderLimits = {
  /** Five Nomad pages (1872 px each): at most 1404 x 9360 RGBA pixels per render. */
  maxHeight: 5 * 1872,
  /** Rendered `![](annotation:…)` images per section, repeated references included. */
  maxImages: MAX_IMAGES_PER_SECTION,
  /** Decoded source pixels of all embedded images together. */
  maxEmbeddedPixels: 16_000_000,
  /** PNG bytes of all embedded images together: every image at the protocol's own limit. */
  maxEmbeddedBytes: MAX_IMAGES_PER_SECTION * LIMITS.imageBytes,
  /** Displayed height of one embedded image (scaled down to fit). */
  maxImageHeight: 2 * 1872,
};

/**
 * One image budget for serif everywhere (local, hosted and PDF export), so a published serif
 * revision always lays out identically and fits a 128 MB renderer isolate.
 */
export const SERIF_LIMITS: RenderLimits = {
  ...RENDER_LIMITS,
  maxEmbeddedPixels: 8_000_000,
  maxEmbeddedBytes: 12 * 1024 * 1024,
};

/** How a platform draws the layout, where it differs from resvg's native binding. */
export interface LayoutOptions {
  readonly limits: RenderLimits;
  /** The `href` of an embedded image: its bytes as a data URI, or a name the platform resolves. */
  readonly href: (annotationId: string, png: Uint8Array) => string;
}

const INLINE_LAYOUT: LayoutOptions = {
  limits: RENDER_LIMITS,
  href: (_annotationId, png) => `data:image/png;base64,${Base64.encode(png)}`,
};

export interface SectionRenderInput {
  readonly docTitle: string;
  readonly documentId: string;
  readonly revision: number;
  readonly typeface?: Typeface;
  readonly section: Section;
  /** Resolves `![](annotation:<id>)` blocks to the stored PNG. */
  readonly annotationImage: (id: string) => Uint8Array | null;
}

/** Font size of a heading, by level. */
const HEADING_SIZE = { 1: 42, 2: 38, 3: 34 } as const;

export const wrap = (text: string, cols: number): string[] => {
  const out: string[] = [];

  for (const rawLine of Str.split(text, "\n")) {
    let line = "";

    for (const word of Arr.filter(Str.split(rawLine, /\s+/), (part) => part !== "")) {
      let w = word;

      while (w.length > cols) {
        if (line !== "") (out.push(line), (line = ""));
        out.push(Str.slice(0, cols)(w));
        w = Str.slice(cols)(w);
      }

      if (line === "") line = w;
      else if (line.length + 1 + w.length <= cols) line += ` ${w}`;
      else (out.push(line), (line = w));
    }

    out.push(line);
  }

  return out;
};

const LABEL_SIZE = 28;

const labelSvg = (item: FigureLabel) =>
  `<text x="${px(item.x)}" y="${px(item.y)}" font-size="${px(item.size ?? LABEL_SIZE)}" font-weight="${item.weight ?? "normal"}" text-anchor="${item.anchor ?? "start"}" fill="${paint(item.fill)}" xml:space="preserve">${esc(item.text)}</text>`;

export interface TextRun {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly text: string;
  readonly anchor: "start" | "middle" | "end";
  /** The measured width of a serif run, in pixels. A mono run has 0.6 em per character. */
  readonly width?: number;
  /** A serif run's words and spaces, placed from where the run starts: the PDF follows them. */
  readonly segments?: ReadonlyArray<TextSegment>;
}

export interface SectionLayout {
  readonly svg: string;
  readonly width: number;
  readonly height: number;
  /** The part of the section from `top` down, for a platform that draws it a band at a time. */
  readonly band: (top: number, rows: number) => string;
  /** Exact text positions placed on the section, in pixels, for searchable PDF export. */
  readonly textRuns: ReadonlyArray<TextRun>;
  /** true when blocks were dropped to stay within RENDER_LIMITS. */
  readonly truncated: boolean;
  readonly embeddedImages: number;
}

/**
 * Lays the section out and builds its SVG. Text and shapes are cheap; the
 * expensive parts (height, embedded images) are budgeted here, before the
 * rasterizer sees anything.
 */
export const layoutSection = (
  input: SectionRenderInput,
  fontFamily: string,
  options: LayoutOptions = INLINE_LAYOUT,
): SectionLayout => {
  if (input.typeface === "serif") {
    return layoutSerifSection(input, { ...options, limits: SERIF_LIMITS });
  }

  const { limits: L, href } = options;
  const inner = PAGE_WIDTH - 2 * MARGIN;
  // Room kept free at the bottom for the truncation notice and the footer.
  const budget = L.maxHeight - 200;
  const parts: string[] = [];
  const textRuns: TextRun[] = [];
  let y = MARGIN;
  let truncated = false;
  const images = imageBudget(input, L, inner);
  let drawing = { top: 0, bottom: 0, svg: "" };
  const fits = (h: number) => y + h <= budget;

  const text = (x: number, size: number, weight: string, lines: string[], lh = 1.4) => {
    for (const l of lines) {
      if (!fits(size * lh)) {
        truncated = true;

        return false;
      }

      y += size * lh;
      parts.push(
        `<text x="${x}" y="${y.toFixed(1)}" font-size="${size}" font-weight="${weight}" xml:space="preserve">${esc(l)}</text>`,
      );

      if (l.length > 0) textRuns.push({ x, y, size, text: l, anchor: "start" });
    }

    return true;
  };

  const cols = (size: number, width = inner) => Math.max(10, Math.floor(width / (size * CHAR_EM)));

  text(MARGIN, 24, "normal", wrap(input.docTitle, cols(24)).slice(0, 3));
  text(MARGIN, 46, "bold", wrap(input.section.title || "(untitled section)", cols(46)).slice(0, 4));
  y += 16;
  parts.push(
    `<line x1="${MARGIN}" x2="${PAGE_WIDTH - MARGIN}" y1="${y}" y2="${y}" stroke="#000" stroke-width="3"/>`,
  );
  y += 12;

  const figure = input.section.figure;

  if (Predicate.isNotNullish(figure)) {
    y += 24;
    drawing = {
      top: y,
      bottom: y + figure.height,
      svg: figureSvg(onWhite(figure), { x: MARGIN, y, clipId: "fig" }, labelSvg),
    };

    for (const item of labelsOf(figure)) {
      textRuns.push({
        x: MARGIN + item.x,
        y: drawing.top + item.y,
        size: item.size ?? LABEL_SIZE,
        text: item.text,
        anchor: item.anchor ?? "start",
      });
    }

    y += figure.height;

    if (figure.caption !== undefined && figure.caption !== "")
      text(MARGIN, 24, "normal", wrap(figure.caption, cols(24)).slice(0, 3));
  }

  for (const block of parseBody(input.section.body)) {
    if (truncated) break;

    if (!fits(18)) {
      truncated = true;
      break;
    }

    y += 18;

    switch (block.type) {
      case "heading": {
        const size = HEADING_SIZE[block.level];
        text(MARGIN, size, "bold", wrap(block.text, cols(size)));
        break;
      }

      case "paragraph":
        text(MARGIN, 32, "normal", wrap(block.text, cols(32)));
        break;
      case "list":
        Arr.every(block.items, (item, i) => {
          const bullet = block.ordered ? `${i + 1}. ` : "• ";
          const lines = wrap(item, cols(32, inner - 48));

          return Arr.every(lines, (l, j) =>
            text(MARGIN + (j === 0 ? 0 : 48), 32, "normal", [j === 0 ? bullet + l : l]),
          );
        });
        break;
      case "code": {
        const top = y + 8;

        const lines = Arr.flatMap(Str.split(block.text, "\n"), (l) =>
          l.length === 0 ? [""] : wrap(l, cols(28, inner - 32)),
        );

        y += 8;
        text(MARGIN + 16, 28, "normal", lines, 1.35);
        y += 16;
        parts.push(
          `<rect x="${MARGIN}" y="${top}" width="${inner}" height="${(y - top).toFixed(1)}" fill="none" stroke="#000" stroke-width="2"/>`,
        );
        break;
      }

      case "image": {
        const found = images.find(block.annotationId);

        if (Result.isFailure(found)) {
          text(MARGIN, 28, "normal", [found.failure]);
          break;
        }

        const { height: h, png, width: w } = found.success;

        if (!fits(h + 8)) {
          truncated = true;
          break;
        }

        images.spend(found.success);
        y += 8;
        parts.push(
          `<image x="${MARGIN}" y="${y}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" href="${esc(href(block.annotationId, png))}"/>`,
          `<rect x="${MARGIN}" y="${y}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" fill="none" stroke="#000" stroke-width="2"/>`,
        );
        y += h;

        if (block.alt !== "") text(MARGIN, 24, "normal", wrap(block.alt, cols(24)).slice(0, 3));
        break;
      }
    }
  }

  if (truncated) {
    y += 24;
    const notice = "… section truncated: too long for one render";
    y += 32 * 1.4;
    parts.push(
      `<text x="${MARGIN}" y="${y.toFixed(1)}" font-size="32" font-weight="bold" xml:space="preserve">${esc(notice)}</text>`,
    );
    textRuns.push({ x: MARGIN, y, size: 32, text: notice, anchor: "start" });
  }

  y += 40;
  parts.push(
    `<line x1="${MARGIN}" x2="${PAGE_WIDTH - MARGIN}" y1="${y}" y2="${y}" stroke="#000" stroke-width="1"/>`,
  );
  y += 20 * 1.4;
  const footer = `${input.documentId} · rev ${input.revision} · ${input.section.id}`;
  parts.push(
    `<text x="${MARGIN}" y="${y.toFixed(1)}" font-size="20" font-weight="normal" xml:space="preserve">${esc(footer)}</text>`,
  );
  textRuns.push({ x: MARGIN, y, size: 20, text: footer, anchor: "start" });
  const height = Math.min(L.maxHeight, Math.ceil(y + MARGIN / 2));
  const ground = `<rect width="${PAGE_WIDTH}" height="${height}" fill="#fff"/>`;

  // resvg aborts on a clipped group that is wholly outside what it draws: only the figure is one.
  const band = (top: number, rows: number) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${PAGE_WIDTH}" height="${rows}" viewBox="0 ${top} ${PAGE_WIDTH} ${rows}" font-family="${esc(fontFamily)}">${ground}<g fill="#000">${drawing.bottom > top && drawing.top < top + rows ? drawing.svg : ""}${Arr.join(parts, "")}</g></svg>`;

  return {
    svg: band(0, height),
    width: PAGE_WIDTH,
    height,
    band,
    textRuns,
    truncated,
    embeddedImages: images.drawn(),
  };
};
