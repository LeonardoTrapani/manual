import { Resvg } from "@resvg/resvg-js";
import {
  MAX_IMAGES_PER_SECTION,
  parseBody,
  type Figure,
  type Paint,
  type Section,
  type Shape,
} from "./document.ts";
import { pngInfo } from "./png.ts";

/** Nomad portrait width in pixels; height grows with the section. */
const PAGE_WIDTH = 1404;

export const MARGIN = 72;

const CHAR_EM = 0.6; // advance width of a monospace glyph, in em

/**
 * Hard caps checked while laying out, before anything is rasterized, so a
 * hostile or careless source cannot make one render arbitrarily expensive.
 */
export const RENDER_LIMITS = {
  /** Five Nomad pages (1872 px each): at most 1404 x 9360 RGBA pixels per render. */
  maxHeight: 5 * 1872,
  /** Rendered `![](annotation:…)` images per section, repeated references included. */
  maxImages: MAX_IMAGES_PER_SECTION,
  /** Decoded source pixels of all embedded images together. */
  maxEmbeddedPixels: 16_000_000,
  /** Displayed height of one embedded image (scaled down to fit). */
  maxImageHeight: 2 * 1872,
} as const;

export interface RenderOptions {
  readonly fontFile: string | null;
  readonly fontFamily: string;
}

export interface SectionRenderInput {
  readonly docTitle: string;
  readonly documentId: string;
  readonly revision: number;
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

export interface SectionLayout {
  readonly svg: string;
  readonly height: number;
  /** true when blocks were dropped to stay within RENDER_LIMITS. */
  readonly truncated: boolean;
  readonly embeddedImages: number;
}

/**
 * Lays the section out and builds its SVG. Text and shapes are cheap; the
 * expensive parts (height, embedded images) are budgeted here, before the
 * rasterizer sees anything.
 */
export const layoutSection = (input: SectionRenderInput, fontFamily: string): SectionLayout => {
  const inner = PAGE_WIDTH - 2 * MARGIN;
  const L = RENDER_LIMITS;
  // Room kept free at the bottom for the truncation notice and the footer.
  const budget = L.maxHeight - 200;
  const parts: string[] = [];
  let y = MARGIN;
  let truncated = false;
  let images = 0;
  let embeddedPixels = 0;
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
    parts.push(figureSvg(figure, MARGIN, y, "fig"));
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
        const info = png ? pngInfo(png) : null;

        if (!png || !info) {
          text(MARGIN, 28, "normal", [`[missing image ${block.annotationId}]`]);
          break;
        }

        const pixels = info.width * info.height;

        if (embeddedPixels + pixels > L.maxEmbeddedPixels) {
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
        y += 8;
        parts.push(
          `<image x="${MARGIN}" y="${y}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" href="data:image/png;base64,${Buffer.from(png).toString("base64")}"/>`,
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
    parts.push(
      `<text x="${MARGIN}" y="${(y += 32 * 1.4).toFixed(1)}" font-size="32" font-weight="bold" xml:space="preserve">${esc("… section truncated: too long for one render")}</text>`,
    );
  }

  y += 40;
  parts.push(
    `<line x1="${MARGIN}" x2="${PAGE_WIDTH - MARGIN}" y1="${y}" y2="${y}" stroke="#000" stroke-width="1"/>`,
  );
  y += 20 * 1.4;
  parts.push(
    `<text x="${MARGIN}" y="${y.toFixed(1)}" font-size="20" font-weight="normal" xml:space="preserve">${esc(`${input.documentId} · rev ${input.revision} · ${input.section.id}`)}</text>`,
  );
  const height = Math.min(L.maxHeight, Math.ceil(y + MARGIN / 2));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${PAGE_WIDTH}" height="${height}" viewBox="0 0 ${PAGE_WIDTH} ${height}" font-family="${esc(fontFamily)}"><rect width="100%" height="100%" fill="#fff"/><g fill="#000">${parts.join("")}</g></svg>`;

  return { svg, height, truncated, embeddedImages: images };
};

const sectionSvg = (input: SectionRenderInput, fontFamily: string): string =>
  layoutSection(input, fontFamily).svg;

/** Concrete monospace family per platform; resvg skips text whose font it cannot find. */
const systemMonospace = (): string =>
  process.platform === "darwin" ? "Menlo" : "DejaVu Sans Mono";

export const renderSectionPng = (input: SectionRenderInput, opts: RenderOptions): Uint8Array => {
  const family = opts.fontFamily === "monospace" ? systemMonospace() : opts.fontFamily;
  const svg = sectionSvg(input, family);

  const resvg = new Resvg(svg, {
    font: opts.fontFile
      ? {
          loadSystemFonts: false,
          fontFiles: [opts.fontFile],
          defaultFontFamily: family,
          monospaceFamily: family,
        }
      : { loadSystemFonts: true, defaultFontFamily: family, monospaceFamily: family },
    background: "#ffffff",
  });

  return resvg.render().asPng();
};
