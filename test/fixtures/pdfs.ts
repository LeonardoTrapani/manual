// Synthetic PDFs for the upload tests: real structure (objects, page tree, cross-reference table,
// trailer), any number of pages of mixed sizes, and filler to reach a size. Never a real document.

import * as Arr from "effect/Array";
import * as Str from "effect/String";

const encoder = new TextEncoder();

/** Page sizes in points: A4, Letter and A4 landscape, in turn. */
const SIZES = [
  [595, 842],
  [612, 792],
  [842, 595],
] as const;

export interface SyntheticPdf {
  readonly pages: number;
  /** At least this many bytes in all, made up with an uncompressed filler stream. */
  readonly minBytes?: number;
  /** A trailer that names an encryption dictionary, as a password-protected PDF has. */
  readonly encrypted?: boolean;
  /** An incremental update that removes the last page, appended after the first `%%EOF`. */
  readonly dropLastPageInUpdate?: boolean;
  /** Changes the filler, so that two PDFs of the same shape have different bytes. */
  readonly seed?: number;
  /** What the page tree root's `/Count` says instead of the page count, such as `4 0 R`. */
  readonly count?: string;
  /** Written in the page tree root just before its `/Count` key: comments, strings, other keys. */
  readonly beforeCount?: string;
  /** Written between objects, right after the page tree root: comments, stray text. */
  readonly afterRoot?: string;
  /** What the first page's text string says instead of naming the page. */
  readonly firstPageText?: string;
}

const concat = (parts: ReadonlyArray<Uint8Array>) => {
  const out = new Uint8Array(Arr.reduce(parts, 0, (sum, part) => sum + part.byteLength));
  let at = 0;

  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }

  return out;
};

const xrefOf = (offsets: ReadonlyArray<number>, base: number) =>
  `xref\n${base} ${offsets.length}\n${Arr.join(
    Arr.map(offsets, (offset) => `${Str.padStart(10, "0")(String(offset))} 00000 n \n`),
    "",
  )}`;

/** A PDF of `pages` pages, each with one line of text naming it. */
export const syntheticPdf = (options: SyntheticPdf): Uint8Array => {
  const { pages } = options;
  const parts: Array<Uint8Array> = [encoder.encode("%PDF-1.7\n%âãÏÓ\n")];
  const offsets: Array<number> = [];
  let length = parts[0]?.byteLength ?? 0;

  const add = (bytes: Uint8Array) => {
    parts.push(bytes);
    length += bytes.byteLength;
  };

  /** A numbered object whose body is a dictionary or a value. */
  const object = (body: string) => {
    offsets.push(length);
    add(encoder.encode(`${offsets.length} 0 obj\n${body}\nendobj\n`));

    return offsets.length;
  };

  /** A numbered stream object. */
  const streamObject = (bytes: Uint8Array) => {
    offsets.push(length);
    add(encoder.encode(`${offsets.length} 0 obj\n<< /Length ${bytes.byteLength} >>\nstream\n`));
    add(bytes);
    add(encoder.encode("\nendstream\nendobj\n"));

    return offsets.length;
  };

  // 1 catalog, 2 page tree, 3 font, then each page and its content.
  const pageIds = Arr.map(Arr.range(0, pages - 1), (index) => 4 + index * 2);

  object("<< /Type /Catalog /Pages 2 0 R >>");
  object(
    `<< /Type /Pages /Kids [${Arr.join(
      Arr.map(pageIds, (id) => `${id} 0 R`),
      " ",
    )}] ${options.beforeCount ?? ""}/Count ${options.count ?? String(pages)} >>`,
  );
  add(encoder.encode(options.afterRoot ?? ""));
  object("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  Arr.forEach(Arr.range(0, pages - 1), (index) => {
    const [width, height] = SIZES[index % SIZES.length] ?? SIZES[0];

    const text = encoder.encode(
      `BT /F1 24 Tf 72 ${height - 96} Td (${
        index === 0 && options.firstPageText !== undefined
          ? options.firstPageText
          : `Synthetic page ${index + 1}`
      }) Tj ET`,
    );

    object(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${
        4 + index * 2 + 1
      } 0 R >>`,
    );
    streamObject(text);
  });

  const fillerTarget = (options.minBytes ?? 0) - length;

  if (fillerTarget > 0) {
    const filler = new Uint8Array(fillerTarget);
    let state = (options.seed ?? 1) >>> 0;

    for (let at = 0; at < filler.byteLength; at += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      filler[at] = state >>> 24;
    }

    streamObject(filler);
  }

  const encrypt =
    options.encrypted === true
      ? object("<< /Filter /Standard /V 2 /R 3 /Length 128 /P -4 /O <00> /U <00> >>")
      : 0;

  const xrefAt = length;

  add(
    encoder.encode(
      `${Str.replace("0000000000 00000 n", "0000000000 65535 f")(xrefOf([0, ...offsets], 0))}trailer\n<< /Size ${
        offsets.length + 1
      } /Root 1 0 R${encrypt > 0 ? ` /Encrypt ${encrypt} 0 R /ID [<00><00>]` : ""} >>\nstartxref\n${xrefAt}\n%%EOF\n`,
    ),
  );

  if (options.dropLastPageInUpdate === true && pages > 1) {
    const rootAt = length;
    const kept = Arr.take(pageIds, pages - 1);

    add(
      encoder.encode(
        `2 0 obj\n<< /Type /Pages /Kids [${Arr.join(
          Arr.map(kept, (id) => `${id} 0 R`),
          " ",
        )}] /Count ${kept.length} >>\nendobj\n`,
      ),
    );

    const updateAt = length;

    add(
      encoder.encode(
        `${xrefOf([rootAt], 2)}trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R /Prev ${xrefAt} >>\nstartxref\n${updateAt}\n%%EOF\n`,
      ),
    );
  }

  return concat(parts);
};

export interface RawPdf {
  /** Written in the trailer's dictionary after `/Root`. */
  readonly trailer?: string;
  /** Written after the end-of-file marker. */
  readonly after?: string;
  /** False for a file whose trailer no `startxref` follows. */
  readonly startxref?: boolean;
}

/**
 * A PDF of exactly `objects`, numbered from 1 (the first is the catalog), with a cross-reference
 * table and a `startxref` that find each where it is written.
 */
export const rawPdf = (objects: ReadonlyArray<string>, options: RawPdf = {}): Uint8Array => {
  const header = encoder.encode("%PDF-1.7\n");

  const written = Arr.map(objects, (object, index) =>
    encoder.encode(`${index + 1} 0 obj\n${object}\nendobj\n`),
  );

  // Where each object starts, in one pass: after the header and every object before it.
  const offsets: Array<number> = [];
  let xrefAt = header.byteLength;

  for (const part of written) {
    offsets.push(xrefAt);
    xrefAt += part.byteLength;
  }

  const table = Str.replace("0000000000 00000 n", "0000000000 65535 f")(xrefOf([0, ...offsets], 0));

  const tail = `${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${options.trailer ?? ""} >>\n${
    options.startxref === false ? "" : `startxref\n${xrefAt}\n`
  }%%EOF\n${options.after ?? ""}`;

  return concat([header, ...written, encoder.encode(tail)]);
};
