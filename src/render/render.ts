import { Optic, Option } from "effect";
import * as Arr from "effect/Array";
import { Base64 } from "effect/encoding";
import {
  MAX_IMAGES_PER_SECTION,
  parseBody,
  type Figure,
  type Paint,
  type Section,
  type Shape,
  type Typeface,
} from "../core/document.ts";
import { LIMITS } from "../protocol/device.ts";
import { pngInfo } from "./png.ts";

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

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export const wrap = (text: string, cols: number): string[] => {
  const out: string[] = [];

  for (const rawLine of text.split("\n")) {
    let line = "";

    for (const word of rawLine.split(/\s+/).filter(Boolean)) {
      let w = word;

      while (w.length > cols) {
        if (line) (out.push(line), (line = ""));
        out.push(w.slice(0, cols));
        w = w.slice(cols);
      }

      if (!line) line = w;
      else if (line.length + 1 + w.length <= cols) line += ` ${w}`;
      else (out.push(line), (line = w));
    }

    out.push(line);
  }

  return out;
};

const PAINT_HEX: Record<Exclude<Paint, "none">, string> = {
  black: "#000",
  gray: "#888",
  white: "#fff",
};

const paint = (p: Paint | undefined, fallback: Paint) => {
  const v = p ?? fallback;

  return v === "none" ? "none" : PAINT_HEX[v];
};

const n = (v: number) => (Math.round(v * 10) / 10).toString();

const shapeSvg = (s: Shape): string => {
  const stroke = (fallback: Paint, sw: number | undefined, dashed: boolean | undefined) => {
    const w = sw ?? 3;

    return ` stroke="${paint("stroke" in s ? s.stroke : undefined, fallback)}" stroke-width="${n(w)}"${dashed ? ` stroke-dasharray="${n(w * 4)} ${n(w * 3)}"` : ""}`;
  };

  switch (s.type) {
    case "rect":
      return `<rect x="${n(s.x)}" y="${n(s.y)}" width="${n(s.width)}" height="${n(s.height)}"${s.radius ? ` rx="${n(s.radius)}"` : ""} fill="${paint(s.fill, "none")}"${stroke("black", s.strokeWidth, s.dashed)}/>`;
    case "ellipse":
      return `<ellipse cx="${n(s.cx)}" cy="${n(s.cy)}" rx="${n(s.rx)}" ry="${n(s.ry)}" fill="${paint(s.fill, "none")}"${stroke("black", s.strokeWidth, s.dashed)}/>`;
    case "line": {
      const parts = [
        `<line x1="${n(s.x1)}" y1="${n(s.y1)}" x2="${n(s.x2)}" y2="${n(s.y2)}"${stroke("black", s.strokeWidth, s.dashed)} stroke-linecap="round"/>`,
      ];

      const head = (fx: number, fy: number, tx: number, ty: number) => {
        const a = Math.atan2(ty - fy, tx - fx);
        const len = Math.max(14, (s.strokeWidth ?? 3) * 5);

        const p = (d: number) =>
          `${n(tx - len * Math.cos(a + d))},${n(ty - len * Math.sin(a + d))}`;

        parts.push(
          `<polygon points="${n(tx)},${n(ty)} ${p(0.45)} ${p(-0.45)}" fill="${paint(s.stroke, "black")}"/>`,
        );
      };

      if (s.arrow === "end" || s.arrow === "both") head(s.x1, s.y1, s.x2, s.y2);

      if (s.arrow === "start" || s.arrow === "both") head(s.x2, s.y2, s.x1, s.y1);

      return parts.join("");
    }

    case "text":
      return `<text x="${n(s.x)}" y="${n(s.y)}" font-size="${n(s.size ?? 28)}" font-weight="${s.weight ?? "normal"}" text-anchor="${s.anchor ?? "start"}" fill="${paint(s.fill, "black")}" xml:space="preserve">${esc(s.text)}</text>`;
  }
};

/** SVG for a validated figure, clipped to its own box. Never contains source markup. */
export const figureSvg = (figure: Figure, x: number, y: number, clipId: string): string =>
  `<clipPath id="${clipId}"><rect width="${figure.width}" height="${figure.height}"/></clipPath>` +
  `<g transform="translate(${n(x)} ${n(y)})" clip-path="url(#${clipId})">${figure.shapes.map(shapeSvg).join("")}</g>`;

/** The figure on a white ground, which gives it the bounds of its box whatever it contains: see `band`. */
const onWhite = (figure: Figure) =>
  Optic.id<Figure>()
    .key("shapes")
    .modify((elements) => [
      {
        type: "rect",
        x: 0,
        y: 0,
        width: figure.width,
        height: figure.height,
        fill: "white",
        stroke: "none",
      },
      ...elements,
    ])(figure);

export interface TextRun {
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly text: string;
  readonly anchor: "start" | "middle" | "end";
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
  { limits: L, href }: LayoutOptions = INLINE_LAYOUT,
): SectionLayout => {
  const inner = PAGE_WIDTH - 2 * MARGIN;
  // Room kept free at the bottom for the truncation notice and the footer.
  const budget = L.maxHeight - 200;
  const parts: string[] = [];
  const textRuns: TextRun[] = [];
  let y = MARGIN;
  let truncated = false;
  let images = 0;
  let embeddedPixels = 0;
  let embeddedBytes = 0;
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

  if (figure) {
    y += 24;
    drawing = {
      top: y,
      bottom: y + figure.height,
      svg: figureSvg(onWhite(figure), MARGIN, y, "fig"),
    };

    for (const item of figure.shapes) {
      if (item.type === "text" && item.text.length > 0) {
        textRuns.push({
          x: MARGIN + item.x,
          y: drawing.top + item.y,
          size: item.size ?? 28,
          text: item.text,
          anchor: item.anchor ?? "start",
        });
      }
    }

    y += figure.height;

    if (figure.caption) text(MARGIN, 24, "normal", wrap(figure.caption, cols(24)).slice(0, 3));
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
        const size = block.level === 1 ? 42 : block.level === 2 ? 38 : 34;
        text(MARGIN, size, "bold", wrap(block.text, cols(size)));
        break;
      }

      case "paragraph":
        text(MARGIN, 32, "normal", wrap(block.text, cols(32)));
        break;
      case "list":
        block.items.every((item, i) => {
          const bullet = block.ordered ? `${i + 1}. ` : "• ";
          const lines = wrap(item, cols(32, inner - 48));

          return lines.every((l, j) =>
            text(MARGIN + (j === 0 ? 0 : 48), 32, "normal", [j === 0 ? bullet + l : l]),
          );
        });
        break;
      case "code": {
        const top = y + 8;

        const lines = block.text
          .split("\n")
          .flatMap((l) => (l.length === 0 ? [""] : wrap(l, cols(28, inner - 32))));

        y += 8;
        text(MARGIN + 16, 28, "normal", lines, 1.35);
        y += 16;
        parts.push(
          `<rect x="${MARGIN}" y="${top}" width="${inner}" height="${(y - top).toFixed(1)}" fill="none" stroke="#000" stroke-width="2"/>`,
        );
        break;
      }

      case "image": {
        if (images >= L.maxImages) {
          text(MARGIN, 28, "normal", [`[image omitted: at most ${L.maxImages} per section]`]);
          break;
        }

        const png = input.annotationImage(block.annotationId);
        const info = Option.fromNullOr(png).pipe(Option.flatMap(pngInfo), Option.getOrNull);

        if (!png || !info) {
          text(MARGIN, 28, "normal", [`[missing image ${block.annotationId}]`]);
          break;
        }

        const pixels = info.width * info.height;

        if (
          embeddedPixels + pixels > L.maxEmbeddedPixels ||
          embeddedBytes + png.byteLength > L.maxEmbeddedBytes
        ) {
          text(MARGIN, 28, "normal", [`[image omitted: too large to embed]`]);
          break;
        }

        const scale = Math.min(1, inner / info.width, L.maxImageHeight / info.height);
        const w = info.width * scale;
        const h = info.height * scale;

        if (!fits(h + 8)) {
          truncated = true;
          break;
        }

        images++;
        embeddedPixels += pixels;
        embeddedBytes += png.byteLength;
        y += 8;
        parts.push(
          `<image x="${MARGIN}" y="${y}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" href="${esc(href(block.annotationId, png))}"/>`,
          `<rect x="${MARGIN}" y="${y}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" fill="none" stroke="#000" stroke-width="2"/>`,
        );
        y += h;

        if (block.alt) text(MARGIN, 24, "normal", wrap(block.alt, cols(24)).slice(0, 3));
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
    embeddedImages: images,
  };
};
