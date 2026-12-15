import { crc32, deflateSync } from "node:zlib";

/** Tiny grayscale raster used to produce real, valid PNG files for tests. */
export class Canvas {
  readonly px: Uint8Array;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.px = new Uint8Array(width * height).fill(255);
  }
  dot(x: number, y: number, r = 1) {
    for (let dy = -r; dy <= r; dy++)
      for (let dx = -r; dx <= r; dx++) {
        const X = Math.round(x + dx);
        const Y = Math.round(y + dy);

        if (X >= 0 && Y >= 0 && X < this.width && Y < this.height) this.px[Y * this.width + X] = 0;
      }
  }
  line(x0: number, y0: number, x1: number, y1: number, r = 2) {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);

    for (let i = 0; i <= steps; i++)
      this.dot(x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps, r);
  }
  rect(x: number, y: number, w: number, h: number, r = 2) {
    this.line(x, y, x + w, y, r);
    this.line(x + w, y, x + w, y + h, r);
    this.line(x + w, y + h, x, y + h, r);
    this.line(x, y + h, x, y, r);
  }
  /** Arrow from (x0,y0) to (x1,y1) with a head at the end. */
  arrow(x0: number, y0: number, x1: number, y1: number, r = 3) {
    this.line(x0, y0, x1, y1, r);
    const a = Math.atan2(y1 - y0, x1 - x0);

    for (const s of [-1, 1])
      this.line(x1, y1, x1 - 40 * Math.cos(a + s * 0.5), y1 - 40 * Math.sin(a + s * 0.5), r);
  }
  png(): Buffer {
    const raw = Buffer.alloc((this.width + 1) * this.height);

    for (let y = 0; y < this.height; y++) {
      raw[y * (this.width + 1)] = 0;
      raw.set(this.px.subarray(y * this.width, (y + 1) * this.width), y * (this.width + 1) + 1);
    }

    const chunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length);
      const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(td) >>> 0);

      return Buffer.concat([len, td, crc]);
    };

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(this.width, 0);
    ihdr.writeUInt32BE(this.height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 0; // grayscale

    return Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]);
  }
}

/** Round 1: a hand-drawn wireframe of the "Locus" expenses screen (header, 3 rows, Total at the bottom). */
export const locusWireframePng = (): Buffer => {
  const c = new Canvas(702, 936);
  c.rect(150, 80, 400, 760, 3); // phone frame
  c.rect(170, 100, 360, 70); // header "Locus"
  c.line(190, 135, 330, 135, 4); // title scribble

  for (let i = 0; i < 3; i++) {
    c.rect(170, 200 + i * 110, 360, 90); // expense rows
    c.line(190, 245 + i * 110, 380, 245 + i * 110);
    c.line(440, 245 + i * 110, 510, 245 + i * 110);
  }

  c.rect(170, 700, 360, 110, 3); // Total box at the bottom
  c.line(190, 755, 290, 755, 4);
  c.line(410, 755, 510, 755, 4);

  return c.png();
};

/** Round 2: lasso crop over the Total section with an arrow pointing to the top. */
export const moveTotalUpArrowPng = (): Buffer => {
  const c = new Canvas(400, 520);
  c.rect(20, 360, 360, 110, 3); // Total box
  c.line(40, 415, 140, 415, 4);
  c.arrow(200, 350, 200, 40, 4); // arrow upwards

  return c.png();
};
