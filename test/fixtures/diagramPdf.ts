// A synthetic PDF that looks like a real document: a heading and body text in the standard fonts, a
// vector chart (axes, a dashed threshold, a polyline, a filled marker square, a circle drawn with
// Bézier curves) and a page footer, on A4, Letter and landscape pages. The marker square moves
// with the page number, so a test can tell which page an image shows. Never a real document.

import * as Arr from "effect/Array";
import * as Str from "effect/String";

const encoder = new TextEncoder();

/** Page sizes in points: A4, Letter and A4 landscape, in turn. */
const SIZES = [
  [595, 842],
  [612, 792],
  [842, 595],
] as const;

/** Where page `index`'s marker square is, in points from the page's top-left corner, 40 pt wide. */
export const markerOf = (index: number) => ({ x: 72 + (index % 8) * 50, y: 330, size: 40 });

export const pageSizeOf = (index: number) => {
  const [width, height] = SIZES[index % SIZES.length] ?? SIZES[0];

  return { width, height };
};

const escape = (text: string) => Str.replace(/([()\\])/gu, "\\$1")(text);

const text = (font: string, size: number, x: number, y: number, line: string) =>
  `BT /${font} ${size} Tf ${x} ${y} Td (${escape(line)}) Tj ET`;

/** A circle of radius r around (cx, cy), as four Bézier curves. */
const circle = (cx: number, cy: number, r: number) => {
  const k = r * 0.5523;

  return Arr.join(
    [
      `${cx + r} ${cy} m`,
      `${cx + r} ${cy + k} ${cx + k} ${cy + r} ${cx} ${cy + r} c`,
      `${cx - k} ${cy + r} ${cx - r} ${cy + k} ${cx - r} ${cy} c`,
      `${cx - r} ${cy - k} ${cx - k} ${cy - r} ${cx} ${cy - r} c`,
      `${cx + k} ${cy - r} ${cx + r} ${cy - k} ${cx + r} ${cy} c`,
      "S",
    ],
    "\n",
  );
};

const contentOf = (index: number, pages: number, title: string) => {
  const { width, height } = pageSizeOf(index);
  const marker = markerOf(index);
  const top = height - 72;
  const chartTop = height - 200;

  const points = Arr.map(Arr.range(0, 20), (step) => {
    const x = 72 + step * ((width - 144) / 20);
    const y = chartTop - 90 + Math.round(40 * Math.sin((step + index) / 2));

    return `${x.toFixed(1)} ${y}`;
  });

  return Arr.join(
    [
      text(
        "F2",
        9,
        72,
        top + 30,
        `${Str.toUpperCase(title)} / SYNTHETIC SAMPLE    ${index + 1} / ${pages}`,
      ),
      text("F2", 28, 72, top - 20, `Signal threshold ${index + 1}`),
      text(
        "F1",
        12,
        72,
        top - 48,
        "The alert rule applies at 75%. Each dot represents one observed event.",
      ),
      // The chart: a frame, a dashed threshold with its label, a polyline and a circle.
      "0.5 w 0 0 0 RG",
      `72 ${chartTop - 160} ${width - 144} 160 re S`,
      "[4 3] 0 d",
      `72 ${chartTop - 40} m ${width - 72} ${chartTop - 40} l S`,
      "[] 0 d",
      text("F2", 12, 80, chartTop - 34, "75% threshold"),
      "2 w",
      `${points[0] ?? "72 0"} m`,
      ...Arr.map(Arr.drop(points, 1), (point) => `${point} l`),
      "S",
      "1 w",
      circle(width - 120, chartTop - 120, 24),
      // The marker square, filled black, where markerOf says.
      "0 0 0 rg",
      `${marker.x} ${height - marker.y - marker.size} ${marker.size} ${marker.size} re f`,
      text(
        "F1",
        12,
        72,
        chartTop - 230,
        "Circle a label or add a note here. All readings in this sample are fictional.",
      ),
      text("F1", 9, 72, 40, "Manual / Sample data only"),
    ],
    "\n",
  );
};

const concat = (parts: ReadonlyArray<Uint8Array>) => {
  const out = new Uint8Array(Arr.reduce(parts, 0, (sum, part) => sum + part.byteLength));

  Arr.reduce(parts, 0, (at, part) => {
    out.set(part, at);

    return at + part.byteLength;
  });

  return out;
};

/** A PDF of `pages` pages like a field guide's: text and a vector chart on each. */
export const diagramPdf = (options: { readonly pages: number; readonly title?: string }) => {
  const title = options.title ?? "Field guide";
  const parts: Array<Uint8Array> = [encoder.encode("%PDF-1.7\n%âãÏÓ\n")];
  const offsets: Array<number> = [];
  let length = parts[0]?.byteLength ?? 0;

  const add = (bytes: Uint8Array) => {
    parts.push(bytes);
    length += bytes.byteLength;
  };

  const object = (body: string) => {
    offsets.push(length);
    add(encoder.encode(`${offsets.length} 0 obj\n${body}\nendobj\n`));
  };

  const pageIds = Arr.map(Arr.range(0, options.pages - 1), (index) => 5 + index * 2);

  object("<< /Type /Catalog /Pages 2 0 R >>");
  object(
    `<< /Type /Pages /Kids [${Arr.join(
      Arr.map(pageIds, (id) => `${id} 0 R`),
      " ",
    )}] /Count ${options.pages} >>`,
  );
  object("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  object("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");

  Arr.forEach(Arr.range(0, options.pages - 1), (index) => {
    const { width, height } = pageSizeOf(index);
    const content = encoder.encode(contentOf(index, options.pages, title));

    object(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${
        6 + index * 2
      } 0 R >>`,
    );
    offsets.push(length);
    add(encoder.encode(`${offsets.length} 0 obj\n<< /Length ${content.byteLength} >>\nstream\n`));
    add(content);
    add(encoder.encode("\nendstream\nendobj\n"));
  });

  const xrefAt = length;

  add(
    encoder.encode(
      `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${Arr.join(
        Arr.map(offsets, (offset) => `${Str.padStart(10, "0")(String(offset))} 00000 n \n`),
        "",
      )}trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`,
    ),
  );

  return concat(parts);
};

/**
 * A two-page PDF whose first page holds one uncompressed RGB image of `width` × `height` pixels,
 * scaled onto the page, and whose second page holds one line of text: a scan-like page whose
 * decoding needs as much memory as the image's pixels.
 */
export const imagePdf = (options: {
  readonly width: number;
  readonly height: number;
  /** What the page tree root's `/Count` says instead of 2, such as `4 0 R`. */
  readonly count?: string;
}) => {
  const pixels = new Uint8Array(options.width * options.height * 3);

  for (let at = 0; at < pixels.byteLength; at += 3) {
    pixels[at] = (at / 3) % 256;
    pixels[at + 1] = 128;
    pixels[at + 2] = 200;
  }

  const parts: Array<Uint8Array> = [encoder.encode("%PDF-1.7\n%âãÏÓ\n")];
  const offsets: Array<number> = [];
  let length = parts[0]?.byteLength ?? 0;

  const add = (bytes: Uint8Array) => {
    parts.push(bytes);
    length += bytes.byteLength;
  };

  const object = (body: string) => {
    offsets.push(length);
    add(encoder.encode(`${offsets.length} 0 obj\n${body}\nendobj\n`));
  };

  const stream = (dictionary: string, bytes: Uint8Array) => {
    offsets.push(length);
    add(
      encoder.encode(
        `${offsets.length} 0 obj\n<< ${dictionary} /Length ${bytes.byteLength} >>\nstream\n`,
      ),
    );
    add(bytes);
    add(encoder.encode("\nendstream\nendobj\n"));
  };

  object("<< /Type /Catalog /Pages 2 0 R >>");
  object(`<< /Type /Pages /Kids [4 0 R 6 0 R] /Count ${options.count ?? "2"} >>`);
  object("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  object(
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Im1 8 0 R >> /Font << /F1 3 0 R >> >> /Contents 5 0 R >>",
  );
  stream(
    "",
    encoder.encode("q 595 0 0 600 0 242 cm /Im1 Do Q BT /F1 24 Tf 72 100 Td (Image page) Tj ET"),
  );
  object(
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents 7 0 R >>",
  );
  stream("", encoder.encode("BT /F1 24 Tf 72 700 Td (Page two text) Tj ET"));
  stream(
    `/Type /XObject /Subtype /Image /Width ${options.width} /Height ${options.height} /ColorSpace /DeviceRGB /BitsPerComponent 8`,
    pixels,
  );

  const xrefAt = length;

  add(
    encoder.encode(
      `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${Arr.join(
        Arr.map(offsets, (offset) => `${Str.padStart(10, "0")(String(offset))} 00000 n \n`),
        "",
      )}trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`,
    ),
  );

  return concat(parts);
};
