import { Resvg } from "@resvg/resvg-js";
import { parseBody, type Section } from "./document.ts";
import { pngInfo } from "./png.ts";

/** Nomad portrait width in pixels; height grows with the section. */
export const PAGE_WIDTH = 1404;
const MARGIN = 72;
const CHAR_EM = 0.6; // advance width of a monospace glyph, in em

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
        if (line) out.push(line), (line = "");
        out.push(w.slice(0, cols));
        w = w.slice(cols);
      }
      if (!line) line = w;
      else if (line.length + 1 + w.length <= cols) line += ` ${w}`;
      else out.push(line), (line = w);
    }
    out.push(line);
  }
  return out;
};

export const sectionSvg = (input: SectionRenderInput, fontFamily: string): string => {
  const inner = PAGE_WIDTH - 2 * MARGIN;
  const parts: string[] = [];
  let y = MARGIN;
  const text = (x: number, size: number, weight: string, lines: string[], lh = 1.4) => {
    for (const l of lines) {
      y += size * lh;
      parts.push(
        `<text x="${x}" y="${y.toFixed(1)}" font-size="${size}" font-weight="${weight}" xml:space="preserve">${esc(l)}</text>`,
      );
    }
  };
  const cols = (size: number, width = inner) => Math.max(10, Math.floor(width / (size * CHAR_EM)));

  text(MARGIN, 24, "normal", wrap(input.docTitle, cols(24)));
  text(MARGIN, 46, "bold", wrap(input.section.title || "(untitled section)", cols(46)));
  y += 16;
  parts.push(`<line x1="${MARGIN}" x2="${PAGE_WIDTH - MARGIN}" y1="${y}" y2="${y}" stroke="#000" stroke-width="3"/>`);
  y += 12;

  for (const block of parseBody(input.section.body)) {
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
        block.items.forEach((item, i) => {
          const bullet = block.ordered ? `${i + 1}. ` : "• ";
          const lines = wrap(item, cols(32, inner - 48));
          lines.forEach((l, j) => text(MARGIN + (j === 0 ? 0 : 48), 32, "normal", [j === 0 ? bullet + l : l]));
        });
        break;
      case "code": {
        const top = y + 8;
        const lines = block.text.split("\n").flatMap((l) => (l.length === 0 ? [""] : wrap(l, cols(28, inner - 32))));
        y += 8;
        text(MARGIN + 16, 28, "normal", lines, 1.35);
        y += 16;
        parts.push(
          `<rect x="${MARGIN}" y="${top}" width="${inner}" height="${(y - top).toFixed(1)}" fill="none" stroke="#000" stroke-width="2"/>`,
        );
        break;
      }
      case "image": {
        const png = input.annotationImage(block.annotationId);
        const info = png ? pngInfo(png) : null;
        if (!png || !info) {
          text(MARGIN, 28, "normal", [`[missing image ${block.annotationId}]`]);
          break;
        }
        const scale = Math.min(1, inner / info.width);
        const w = info.width * scale;
        const h = info.height * scale;
        y += 8;
        parts.push(
          `<image x="${MARGIN}" y="${y}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" href="data:image/png;base64,${Buffer.from(png).toString("base64")}"/>`,
          `<rect x="${MARGIN}" y="${y}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" fill="none" stroke="#000" stroke-width="2"/>`,
        );
        y += h;
        if (block.alt) text(MARGIN, 24, "normal", wrap(block.alt, cols(24)));
        break;
      }
    }
  }
  y += 40;
  parts.push(`<line x1="${MARGIN}" x2="${PAGE_WIDTH - MARGIN}" y1="${y}" y2="${y}" stroke="#000" stroke-width="1"/>`);
  text(MARGIN, 20, "normal", [`${input.documentId} · rev ${input.revision} · ${input.section.id}`]);
  const height = Math.ceil(y + MARGIN / 2);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${PAGE_WIDTH}" height="${height}" viewBox="0 0 ${PAGE_WIDTH} ${height}" font-family="${esc(fontFamily)}"><rect width="100%" height="100%" fill="#fff"/><g fill="#000">${parts.join("")}</g></svg>`;
};

/** Concrete monospace family per platform; resvg skips text whose font it cannot find. */
const systemMonospace = (): string => (process.platform === "darwin" ? "Menlo" : "DejaVu Sans Mono");

export const renderSectionPng = (input: SectionRenderInput, opts: RenderOptions): Uint8Array => {
  const family = opts.fontFamily === "monospace" ? systemMonospace() : opts.fontFamily;
  const svg = sectionSvg(input, family);
  const resvg = new Resvg(svg, {
    font: opts.fontFile
      ? { loadSystemFonts: false, fontFiles: [opts.fontFile], defaultFontFamily: family, monospaceFamily: family }
      : { loadSystemFonts: true, defaultFontFamily: family, monospaceFamily: family },
    background: "#ffffff",
  });
  return resvg.render().asPng();
};
