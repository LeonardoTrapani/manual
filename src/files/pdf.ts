// Dependency-free streaming PDF 1.7 writer.
// Streams one page at a time (one PNG in memory at once), embeds PNGs losslessly via FlateDecode
// with /Predictor 15 (or lossless re-encode + /SMask when alpha is present), writes Nomad-sized
// pages (336.96 pt wide at 300 PPI), UTF-16BE metadata, and an optional invisible Unicode search
// layer (`3 Tr`) using Standard-14 /Courier fonts with per-page ToUnicode CMaps (no embedded font
// binary needed, full Unicode extraction). Text sits where the layout put it: 0.6 em per character for
// mono, measured words for serif.

import { DateTime, Match, Option, Result } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import type { TextRun } from "../render/render.ts";
import { compressBytes, utf8Bytes } from "./bytes.ts";
import { preparePngForPdf, type PdfImageData } from "./pngCodec.ts";

/** Supernote Nomad portrait width in pixels (1404 px at 300 PPI = 4.68 in = 336.96 pt). */
const NOMAD_WIDTH_PX = 1404;

const NOMAD_HEIGHT_PX = 1872;

const PT_PER_PX = 72 / 300;

export const NOMAD_WIDTH_PT = NOMAD_WIDTH_PX * PT_PER_PX;

export const NOMAD_HEIGHT_PT = NOMAD_HEIGHT_PX * PT_PER_PX;

const CHAR_EM = 0.6;

/** Printable single-byte code range per invisible Courier font (223 distinct Unicode chars each). */
const FIRST_CHAR = 32;

const LAST_CHAR = 254;

const CHARS_PER_FONT = LAST_CHAR - FIRST_CHAR + 1;

const COURIER_WIDTHS = Arr.join(Arr.replicate("600", CHARS_PER_FONT), " ");

export interface PdfMetadata {
  readonly title: string;
  readonly subject: string;
  readonly keywords: string;
  /** Unix epoch milliseconds for PDF CreationDate. */
  readonly createdAtMs: number;
}

export interface PdfOverlay {
  readonly png: Uint8Array;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type PdfPageSpec =
  | {
      readonly kind: "image";
      readonly png: Uint8Array;
      /** Invisible text layer in source-image pixel coordinates (top-down). */
      readonly textRuns?: ReadonlyArray<TextRun>;
      /** Inline overlays in source-image pixel coordinates (top-down). */
      readonly overlays?: ReadonlyArray<PdfOverlay>;
    }
  | {
      readonly kind: "captioned";
      readonly png: Uint8Array;
      readonly heading: string;
      readonly lines: ReadonlyArray<string>;
    };

const fmt = (value: number): string => {
  const rounded = Math.round(value * 100) / 100;

  return Object.is(rounded, -0) ? "0" : rounded.toString();
};

/** A horizontal stretch: finer than a length, and never zero, which a text matrix can not be. */
const fmtStretch = (value: number): string =>
  Math.max(0.0001, Math.round(value * 10_000) / 10_000).toString();

const hexByte = (value: number): string =>
  Str.padStart(2, "0")(Str.toUpperCase(value.toString(16)));

const hex16 = (value: number): string => Str.padStart(4, "0")(Str.toUpperCase(value.toString(16)));

/** Encodes a JS string as a PDF UTF-16BE hex string with BOM (`<FEFF...>`). */
const pdfUnicodeHex = (text: string): string => {
  const parts: Array<string> = ["FEFF"];

  for (let i = 0; i < text.length; i += 1) {
    parts.push(hex16(Option.getOrElse(Str.charCodeAt(i)(text), () => 0)));
  }

  return `<${Arr.join(parts, "")}>`;
};

const pdfDate = (epochMs: number): string => {
  const parts = DateTime.toPartsUtc(DateTime.makeUnsafe(epochMs));
  const pad = (n: number) => Str.padStart(2, "0")(String(n));

  return (
    `(D:${parts.year}${pad(parts.month)}${pad(parts.day)}` +
    `${pad(parts.hour)}${pad(parts.minute)}${pad(parts.second)}Z)`
  );
};

/** Maps Unicode code points outside Latin-1 to their WinAnsi byte values for visible captions. */
const WIN_ANSI_EXTRAS = new Map<number, number>([
  [0x20ac, 0x80],
  [0x201a, 0x82],
  [0x0192, 0x83],
  [0x201e, 0x84],
  [0x2026, 0x85],
  [0x2020, 0x86],
  [0x2021, 0x87],
  [0x02c6, 0x88],
  [0x2030, 0x89],
  [0x0160, 0x8a],
  [0x2039, 0x8b],
  [0x0152, 0x8c],
  [0x017d, 0x8e],
  [0x2018, 0x91],
  [0x2019, 0x92],
  [0x201c, 0x93],
  [0x201d, 0x94],
  [0x2022, 0x95],
  [0x2013, 0x96],
  [0x2014, 0x97],
  [0x02dc, 0x98],
  [0x2122, 0x99],
  [0x0161, 0x9a],
  [0x203a, 0x9b],
  [0x0153, 0x9c],
  [0x017e, 0x9e],
  [0x0178, 0x9f],
]);

const pdfWinAnsiHex = (text: string): string => {
  const bytes: Array<string> = [];

  for (const ch of text) {
    const cp = Option.getOrElse(Str.codePointAt(0)(ch), () => 0x3f);

    if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) {
      bytes.push(hexByte(cp));
    } else {
      bytes.push(hexByte(WIN_ANSI_EXTRAS.get(cp) ?? 0x3f));
    }
  }

  return `<${Arr.join(bytes, "")}>`;
};

interface InvisibleFontSlot {
  readonly fontObjId: number;
  readonly cmapObjId: number;
  readonly name: string;
  readonly entries: Array<readonly [code: number, ch: string]>;
}

/**
 * Allocates single-byte Standard-14 Courier fonts + ToUnicode CMaps lazily across pages so any
 * Unicode character extracts accurately without embedding a font file or triggering viewer warnings.
 */
const createInvisibleFontPool = (allocId: () => number) => {
  const slots: Array<InvisibleFontSlot> = [];
  const lookup = new Map<string, readonly [slotIndex: number, code: number]>();

  const slotFor = (ch: string): readonly [slotIndex: number, code: number] => {
    const existing = lookup.get(ch);

    if (existing !== undefined) return existing;

    let slotIndex = slots.length - 1;
    let slot = slotIndex >= 0 ? slots[slotIndex] : undefined;

    if (slot === undefined || slot.entries.length >= CHARS_PER_FONT) {
      slotIndex = slots.length;
      slot = {
        fontObjId: allocId(),
        cmapObjId: allocId(),
        name: `/FInv${slotIndex}`,
        entries: [],
      };
      slots.push(slot);
    }

    const code = FIRST_CHAR + slot.entries.length;
    const assigned = [slotIndex, code] as const;

    slot.entries.push([code, ch]);
    lookup.set(ch, assigned);

    return assigned;
  };

  const cmapOf = (slot: InvisibleFontSlot): string => {
    const blocks: Array<string> = [];

    for (let i = 0; i < slot.entries.length; i += 100) {
      const slice = slot.entries.slice(i, i + 100);

      const lines = Arr.map(slice, ([code, ch]) => {
        const units: Array<string> = [];

        for (let j = 0; j < ch.length; j += 1) {
          units.push(hex16(Option.getOrElse(Str.charCodeAt(j)(ch), () => 0)));
        }

        return `<${hexByte(code)}> <${Arr.join(units, "")}>`;
      });

      blocks.push(`${slice.length} beginbfchar\n${Arr.join(lines, "\n")}\nendbfchar`);
    }

    return Arr.join(
      [
        "/CIDInit /ProcSet findresource begin",
        "12 dict begin",
        "begincmap",
        "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
        "/CMapName /Adobe-Identity-UCS def",
        "/CMapType 2 def",
        "1 begincodespacerange",
        "<00> <FF>",
        "endcodespacerange",
        ...blocks,
        "endcmap",
        "CMapName currentdict /CMap defineresource pop",
        "end",
        "end",
      ],
      "\n",
    );
  };

  return { slots, slotFor, cmapOf };
};

const imageColorSpaceEntry = (image: PdfImageData, paletteObjId: Option.Option<number>): string => {
  switch (image.colorSpace.kind) {
    case "gray":
      return "/DeviceGray";
    case "rgb":
      return "/DeviceRGB";
    case "indexed": {
      const count = image.colorSpace.palette.byteLength / 3 - 1;

      const ref = Option.match(paletteObjId, {
        onNone: () => "<>",
        onSome: (id) => `${id} 0 R`,
      });

      return `[/Indexed /DeviceRGB ${count} ${ref}]`;
    }
  }
};

const imageDict = (
  image: PdfImageData,
  paletteObjId: Option.Option<number>,
  smaskObjId: Option.Option<number>,
): string => {
  const lines = [
    "<<",
    "/Type /XObject",
    "/Subtype /Image",
    `/Width ${image.width}`,
    `/Height ${image.height}`,
    `/ColorSpace ${imageColorSpaceEntry(image, paletteObjId)}`,
    `/BitsPerComponent ${image.bitsPerComponent}`,
    "/Filter /FlateDecode",
  ];

  if (image.predictor) {
    lines.push(
      `/DecodeParms << /Predictor 15 /Colors ${image.colors} /BitsPerComponent ${image.bitsPerComponent} /Columns ${image.width} >>`,
    );
  }

  if (Option.isSome(smaskObjId)) {
    lines.push(`/SMask ${smaskObjId.value} 0 R`);
  }

  lines.push(`/Length ${image.data.byteLength}`, ">>");

  return Arr.join(lines, "\n");
};

const smaskDict = (width: number, height: number, length: number): string =>
  Arr.join(
    [
      "<<",
      "/Type /XObject",
      "/Subtype /Image",
      `/Width ${width}`,
      `/Height ${height}`,
      "/ColorSpace /DeviceGray",
      "/BitsPerComponent 8",
      "/Filter /FlateDecode",
      `/DecodeParms << /Predictor 15 /Colors 1 /BitsPerComponent 8 /Columns ${width} >>`,
      `/Length ${length}`,
      ">>",
    ],
    "\n",
  );

const anchoredX = (anchor: TextRun["anchor"], baseX: number, advance: number): number =>
  Match.value(anchor).pipe(
    Match.when("middle", () => baseX - advance / 2),
    Match.when("end", () => baseX - advance),
    Match.orElse(() => baseX),
  );

const EMPTY_SLOTS: ReadonlyArray<InvisibleFontSlot> = [];

const invisibleTextOps = (
  runs: ReadonlyArray<TextRun>,
  scale: number,
  pageHeightPt: number,
  pool: ReturnType<typeof createInvisibleFontPool>,
) => {
  if (runs.length === 0) return { ops: "", usedSlots: EMPTY_SLOTS };

  const ops: Array<string> = ["BT", "3 Tr"];
  const used = new Set<number>();

  const emitChars = (chars: ReadonlyArray<string>, sizePt: number) => {
    let currentSlot = -1;
    let hexRun: Array<string> = [];

    const flush = () => {
      if (currentSlot < 0 || hexRun.length === 0) return;

      const slot = pool.slots[currentSlot];

      if (slot !== undefined) {
        ops.push(`${slot.name} ${fmt(sizePt)} Tf`);
        ops.push(`<${Arr.join(hexRun, "")}> Tj`);
      }

      hexRun = [];
    };

    for (const ch of chars) {
      const [slotIndex, code] = pool.slotFor(ch);

      used.add(slotIndex);

      if (slotIndex !== currentSlot) {
        flush();
        currentSlot = slotIndex;
      }

      hexRun.push(hexByte(code));
    }

    flush();
  };

  for (const run of runs) {
    if (run.text.length === 0) continue;

    const sizePt = run.size * scale;
    const courier = (text: string) => [...text].length * CHAR_EM * sizePt;
    const width = run.width === undefined ? courier(run.text) : run.width * scale;
    const pdfX = anchoredX(run.anchor, run.x * scale, width);
    const pdfY = pageHeightPt - run.y * scale;

    // A measured run goes word by word, each stretched to the width it has on the page.
    const segments = run.segments ?? [{ dx: 0, width: width / scale, text: run.text }];

    for (const segment of segments) {
      const stretch = (segment.width * scale) / courier(segment.text);

      ops.push(`${fmtStretch(stretch)} 0 0 1 ${fmt(pdfX + segment.dx * scale)} ${fmt(pdfY)} Tm`);
      emitChars([...segment.text], sizePt);
    }
  }

  ops.push("ET");

  const usedSlots = Arr.filterMap([...used], (index) => {
    const slot = pool.slots[index];

    return slot === undefined ? Result.failVoid : Result.succeed(slot);
  });

  return { ops: Arr.join(ops, "\n"), usedSlots };
};

const wrapCaptionLine = (text: string, maxCols: number): ReadonlyArray<string> => {
  const out: Array<string> = [];
  let line = "";

  for (const word of Str.split(/\s+/u)(text)) {
    if (word.length === 0) continue;

    if (line.length === 0) {
      line = word;
    } else if (line.length + 1 + word.length <= maxCols) {
      line = `${line} ${word}`;
    } else {
      out.push(line);
      line = word;
    }
  }

  if (line.length > 0) out.push(line);

  return out;
};

/**
 * Streams a PDF 1.7 document from a ReadableStream of page specifications.
 * Holds only one page's PNG in memory at a time; emits invisible fonts, `/Pages`, `xref` and
 * trailer after all pages have been streamed.
 */
export const streamPdf = (
  meta: PdfMetadata,
  pages: ReadableStream<PdfPageSpec>,
): ReadableStream<Uint8Array<ArrayBuffer>> => {
  // One step per read of the reader: the header, then one page, then the trailer. A slow client
  // holds at most one page; a cancelled download cancels the pages, so no more are read.
  let step = (): Promise<void> => Promise.resolve();
  let stop = (): Promise<void> => Promise.resolve();

  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      let byteOffset = 0;
      const offsets = new Map<number, number>();
      let nextObjId = 6; // 1 Catalog, 2 Pages, 3 Info, 4 Multiply GS, 5 Caption Font
      const pageIds: Array<number> = [];

      const emit = (chunk: Uint8Array<ArrayBuffer>) => {
        if (chunk.byteLength === 0) return;

        byteOffset += chunk.byteLength;
        controller.enqueue(chunk);
      };

      const emitText = (text: string) => emit(utf8Bytes(text));

      const allocId = () => {
        const id = nextObjId;

        nextObjId += 1;

        return id;
      };

      const fontPool = createInvisibleFontPool(allocId);

      const emitObject = (id: number, body: string) => {
        offsets.set(id, byteOffset);
        emitText(`${id} 0 obj\n${body}\nendobj\n`);
      };

      const emitStreamObject = (id: number, dict: string, data: Uint8Array) => {
        offsets.set(id, byteOffset);
        emitText(`${id} 0 obj\n${dict}\nstream\n`);
        const copy = new Uint8Array(new ArrayBuffer(data.byteLength));

        copy.set(data);
        emit(copy);
        emitText("\nendstream\nendobj\n");
      };

      const emitImageObject = (image: PdfImageData): number => {
        let paletteObjId: Option.Option<number> = Option.none();

        if (image.colorSpace.kind === "indexed") {
          const palId = allocId();

          emitStreamObject(
            palId,
            `<< /Length ${image.colorSpace.palette.byteLength} >>`,
            image.colorSpace.palette,
          );
          paletteObjId = Option.some(palId);
        }

        let smaskObjId: Option.Option<number> = Option.none();

        if (Option.isSome(image.smask)) {
          const smId = allocId();

          emitStreamObject(
            smId,
            smaskDict(image.width, image.height, image.smask.value.byteLength),
            image.smask.value,
          );
          smaskObjId = Option.some(smId);
        }

        const imageId = allocId();

        emitStreamObject(imageId, imageDict(image, paletteObjId, smaskObjId), image.data);

        return imageId;
      };

      const emitOverlays = (
        overlays: ReadonlyArray<PdfOverlay>,
        scale: number,
        pageH: number,
        xObjects: Array<string>,
        ops: Array<string>,
        index: number,
        needsMultiply: boolean,
      ): Promise<boolean> => {
        const overlay = overlays[index];

        if (overlay === undefined) return Promise.resolve(needsMultiply);

        return preparePngForPdf(overlay.png).then((overlayImg) => {
          const overlayId = emitImageObject(overlayImg);
          const name = `/ImO${index}`;

          xObjects.push(`${name} ${overlayId} 0 R`);
          const ox = overlay.x * scale;
          const ow = overlay.width * scale;
          const oh = overlay.height * scale;
          const oy = pageH - (overlay.y + overlay.height) * scale;

          const multiplyNext = Option.isSome(overlayImg.smask) ? needsMultiply : true;

          if (Option.isSome(overlayImg.smask)) {
            ops.push(`q ${fmt(ow)} 0 0 ${fmt(oh)} ${fmt(ox)} ${fmt(oy)} cm ${name} Do Q`);
          } else {
            ops.push(`q /GSMul gs ${fmt(ow)} 0 0 ${fmt(oh)} ${fmt(ox)} ${fmt(oy)} cm ${name} Do Q`);
          }

          return emitOverlays(overlays, scale, pageH, xObjects, ops, index + 1, multiplyNext);
        });
      };

      const emitImagePage = (
        page: Extract<PdfPageSpec, { readonly kind: "image" }>,
      ): Promise<void> =>
        preparePngForPdf(page.png).then((primary) => {
          const primaryId = emitImageObject(primary);
          const scale = NOMAD_WIDTH_PT / primary.width;
          const pageW = NOMAD_WIDTH_PT;
          const pageH = primary.height * scale;
          const xObjects: Array<string> = [`/Im0 ${primaryId} 0 R`];
          const ops: Array<string> = [`q ${fmt(pageW)} 0 0 ${fmt(pageH)} 0 0 cm /Im0 Do Q`];

          const overlaysDone =
            page.overlays !== undefined && page.overlays.length > 0
              ? emitOverlays(page.overlays, scale, pageH, xObjects, ops, 0, false)
              : Promise.resolve(false);

          return overlaysDone.then((needsMultiply) => {
            const textLayer =
              page.textRuns !== undefined && page.textRuns.length > 0
                ? invisibleTextOps(page.textRuns, scale, pageH, fontPool)
                : { ops: "", usedSlots: EMPTY_SLOTS };

            if (textLayer.ops.length > 0) ops.push(textLayer.ops);

            return compressBytes(utf8Bytes(Arr.join(ops, "\n")), "deflate").then(
              (compressedOps) => {
                const contentId = allocId();

                emitStreamObject(
                  contentId,
                  `<< /Filter /FlateDecode /Length ${compressedOps.byteLength} >>`,
                  compressedOps,
                );

                const fontEntries =
                  textLayer.usedSlots.length > 0
                    ? `/Font << ${Arr.join(
                        Arr.map(
                          textLayer.usedSlots,
                          (slot) => `${slot.name} ${slot.fontObjId} 0 R`,
                        ),
                        " ",
                      )} >>`
                    : "";

                const gsEntries = needsMultiply ? "/ExtGState << /GSMul 4 0 R >>" : "";
                const pageId = allocId();

                emitObject(
                  pageId,
                  Arr.join(
                    [
                      "<<",
                      "/Type /Page",
                      "/Parent 2 0 R",
                      `/MediaBox [0 0 ${fmt(pageW)} ${fmt(pageH)}]`,
                      `/Resources << /XObject << ${Arr.join(xObjects, " ")} >> ${fontEntries} ${gsEntries} >>`,
                      `/Contents ${contentId} 0 R`,
                      ">>",
                    ],
                    "\n",
                  ),
                );
                pageIds.push(pageId);
              },
            );
          });
        });

      const emitCaptionedPage = (
        page: Extract<PdfPageSpec, { readonly kind: "captioned" }>,
      ): Promise<void> =>
        preparePngForPdf(page.png).then((img) => {
          const imgId = emitImageObject(img);
          const margin = 18;
          const pageW = NOMAD_WIDTH_PT;
          const innerW = pageW - 2 * margin;
          const headingLines = wrapCaptionLine(page.heading, 48);
          const bodyLines = Arr.flatMap(page.lines, (line) => wrapCaptionLine(line, 62));
          const headerH = margin + headingLines.length * 14 + bodyLines.length * 11 + 14;
          const imgScale = Math.min(PT_PER_PX, innerW / img.width);
          const drawW = img.width * imgScale;
          const drawH = img.height * imgScale;
          const pageH = Math.max(NOMAD_HEIGHT_PT, headerH + drawH + margin);
          const ops: Array<string> = ["0 g", "BT"];
          let cursorY = pageH - margin - 10;

          for (const line of headingLines) {
            ops.push(
              `/FCap 11 Tf 1 0 0 1 ${fmt(margin)} ${fmt(cursorY)} Tm ${pdfWinAnsiHex(line)} Tj`,
            );
            cursorY -= 14;
          }

          for (const line of bodyLines) {
            ops.push(
              `/FCap 8.5 Tf 1 0 0 1 ${fmt(margin)} ${fmt(cursorY)} Tm ${pdfWinAnsiHex(line)} Tj`,
            );
            cursorY -= 11;
          }

          ops.push("ET");
          const ruleY = cursorY - 2;

          ops.push(`0.5 w ${fmt(margin)} ${fmt(ruleY)} m ${fmt(pageW - margin)} ${fmt(ruleY)} l S`);
          const drawX = margin + (innerW - drawW) / 2;
          const drawY = ruleY - 10 - drawH;

          ops.push(`q ${fmt(drawW)} 0 0 ${fmt(drawH)} ${fmt(drawX)} ${fmt(drawY)} cm /Im0 Do Q`);
          ops.push(`0.5 w ${fmt(drawX)} ${fmt(drawY)} ${fmt(drawW)} ${fmt(drawH)} re S`);

          return compressBytes(utf8Bytes(Arr.join(ops, "\n")), "deflate").then((compressedOps) => {
            const contentId = allocId();

            emitStreamObject(
              contentId,
              `<< /Filter /FlateDecode /Length ${compressedOps.byteLength} >>`,
              compressedOps,
            );

            const pageId = allocId();

            emitObject(
              pageId,
              Arr.join(
                [
                  "<<",
                  "/Type /Page",
                  "/Parent 2 0 R",
                  `/MediaBox [0 0 ${fmt(pageW)} ${fmt(pageH)}]`,
                  `/Resources << /XObject << /Im0 ${imgId} 0 R >> /Font << /FCap 5 0 R >> >>`,
                  `/Contents ${contentId} 0 R`,
                  ">>",
                ],
                "\n",
              ),
            );
            pageIds.push(pageId);
          });
        });

      const emitFonts = (index: number): Promise<void> => {
        const slot = fontPool.slots[index];

        if (slot === undefined) return Promise.resolve();

        return compressBytes(utf8Bytes(fontPool.cmapOf(slot)), "deflate").then((cmapCompressed) => {
          emitStreamObject(
            slot.cmapObjId,
            `<< /Filter /FlateDecode /Length ${cmapCompressed.byteLength} >>`,
            cmapCompressed,
          );
          emitObject(
            slot.fontObjId,
            Arr.join(
              [
                "<<",
                "/Type /Font",
                "/Subtype /Type1",
                "/BaseFont /Courier",
                `/FirstChar ${FIRST_CHAR}`,
                `/LastChar ${LAST_CHAR}`,
                `/Widths [${COURIER_WIDTHS}]`,
                `/ToUnicode ${slot.cmapObjId} 0 R`,
                ">>",
              ],
              "\n",
            ),
          );

          return emitFonts(index + 1);
        });
      };

      /** Emits the next page: false when there was none. */
      const pumpPage = (reader: ReadableStreamDefaultReader<PdfPageSpec>): Promise<boolean> =>
        reader.read().then((next) => {
          if (next.done) return false;

          const page = next.value;
          const emitted = page.kind === "image" ? emitImagePage(page) : emitCaptionedPage(page);

          return emitted.then(() => true);
        });

      const begin = (): void => {
        emit(
          new Uint8Array(
            new Uint8Array([
              0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3,
              0x0a,
            ]).buffer,
          ),
        );

        emitObject(1, "<< /Type /Catalog /Pages 2 0 R >>");
        emitObject(
          3,
          Arr.join(
            [
              "<<",
              `/Title ${pdfUnicodeHex(meta.title)}`,
              `/Subject ${pdfUnicodeHex(meta.subject)}`,
              `/Keywords ${pdfUnicodeHex(meta.keywords)}`,
              "/Creator (Manual)",
              "/Producer (Manual)",
              `/CreationDate ${pdfDate(meta.createdAtMs)}`,
              ">>",
            ],
            "\n",
          ),
        );
        emitObject(4, "<< /Type /ExtGState /BM /Multiply >>");
        emitObject(
          5,
          "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
        );
      };

      const finish = (): Promise<void> =>
        Promise.resolve()
          .then(() => emitFonts(0))
          .then(() => {
            const kids = Arr.join(
              Arr.map(pageIds, (id) => `${id} 0 R`),
              " ",
            );

            emitObject(2, `<< /Type /Pages /Kids [${kids}] /Count ${pageIds.length} >>`);

            const xrefOffset = byteOffset;

            const xrefLines: Array<string> = ["xref", `0 ${nextObjId}`, "0000000000 65535 f "];

            for (let id = 1; id < nextObjId; id += 1) {
              const offset = offsets.get(id) ?? 0;

              xrefLines.push(`${Str.padStart(10, "0")(String(offset))} 00000 n `);
            }

            emitText(`${Arr.join(xrefLines, "\n")}\n`);
            emitText(
              `trailer\n<< /Size ${nextObjId} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
            );
            controller.close();
          });

      const reader = pages.getReader();
      let begun = false;

      step = () => {
        if (!begun) {
          begun = true;
          begin();

          return Promise.resolve();
        }

        return pumpPage(reader).then((more) => (more ? undefined : finish()));
      };

      stop = () => reader.cancel();
    },
    pull: () => step(),
    cancel: () => stop(),
  });
};
