// Writes src/render/serifMetrics.json (`pnpm fonts:widths`): the advance widths (cmap, hmtx),
// standard ligatures (GSUB `liga`), kerning (GPOS `kern`) and right-hand ink overhang (glyf) of the
// bundled Source Serif 4. Layout reads that table and never a font file, because hosted Manual lays
// sections out in a Worker that has none. test/serif.test.ts fails when the table and the fonts
// disagree.

import { fileURLToPath } from "node:url";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Option } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

import { jsonText } from "../src/core/json.ts";
import { FONT_FILES } from "../src/render/fontFiles.ts";

interface ClassKernTable {
  readonly cov: ReadonlyArray<number>;
  readonly c1: ReadonlyArray<number>;
  readonly c2: ReadonlyArray<number>;
  readonly pairs: ReadonlyArray<number>;
}

interface FontFaceMetrics {
  readonly unitsPerEm: number;
  /** Flat [codePoint, glyphId, ...] sorted by codePoint. */
  readonly cmap: ReadonlyArray<number>;
  /** Flat [glyphId, advanceWidth, ...] for every reachable glyphId (cmap + ligatures). */
  readonly advances: ReadonlyArray<number>;
  /** Flat [glyphId, units, ...] for glyphs whose ink ends to the right of their advance, like `f`. */
  readonly overhangs: ReadonlyArray<number>;
  /** Each entry is [ligGlyphId, ...componentGlyphIds], longest-first as declared in GSUB. */
  readonly ligatures: ReadonlyArray<ReadonlyArray<number>>;
  /** Flat [leftGid, rightGid, xAdvanceAdjust, ...] from PairPos Format 1 subtables. */
  readonly directKern: ReadonlyArray<number>;
  /** PairPos Format 2 class kerning subtables restricted to reachable glyphs. */
  readonly classKerns: ReadonlyArray<ClassKernTable>;
}

interface Kerning {
  readonly directKern: ReadonlyArray<number>;
  readonly classKerns: ReadonlyArray<ClassKernTable>;
}

/** The three font files the table is made from. */
interface FontBytes {
  readonly regular: Uint8Array;
  readonly bold: Uint8Array;
  readonly mono: Uint8Array;
}

const OUTPUT_PATH = fileURLToPath(new URL("../src/render/serifMetrics.json", import.meta.url));

const u16 = (view: DataView, offset: number): number => view.getUint16(offset, false);

const i16 = (view: DataView, offset: number): number => view.getInt16(offset, false);

const u32 = (view: DataView, offset: number): number => view.getUint32(offset, false);

const tagAt = (bytes: Uint8Array, offset: number): string =>
  String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );

const parseTableDirectory = (bytes: Uint8Array, view: DataView): ReadonlyMap<string, number> => {
  const numTables = u16(view, 4);
  const directory = new Map<string, number>();

  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;

    directory.set(tagAt(bytes, rec), u32(view, rec + 8));
  }

  return directory;
};

const requireTable = (directory: ReadonlyMap<string, number>, name: string): number =>
  Option.getOrThrowWith(
    Option.fromUndefinedOr(directory.get(name)),
    () => new Error(`TTF is missing required table "${name}"`),
  );

const readCoverage = (view: DataView, offset: number): ReadonlyArray<number> => {
  const format = u16(view, offset);
  const count = u16(view, offset + 2);
  const gids: Array<number> = [];

  if (format === 1) {
    for (let i = 0; i < count; i += 1) gids.push(u16(view, offset + 4 + i * 2));

    return gids;
  }

  for (let i = 0; i < count; i += 1) {
    const start = u16(view, offset + 4 + i * 6);
    const end = u16(view, offset + 6 + i * 6);

    for (let gid = start; gid <= end; gid += 1) gids.push(gid);
  }

  return gids;
};

const readClassDef = (view: DataView, offset: number): ReadonlyMap<number, number> => {
  const format = u16(view, offset);
  const map = new Map<number, number>();

  if (format === 1) {
    const start = u16(view, offset + 2);
    const count = u16(view, offset + 4);

    for (let i = 0; i < count; i += 1) {
      const cls = u16(view, offset + 6 + i * 2);

      if (cls !== 0) map.set(start + i, cls);
    }

    return map;
  }

  const count = u16(view, offset + 2);

  for (let i = 0; i < count; i += 1) {
    const start = u16(view, offset + 4 + i * 6);
    const end = u16(view, offset + 6 + i * 6);
    const cls = u16(view, offset + 8 + i * 6);

    if (cls !== 0) {
      for (let gid = start; gid <= end; gid += 1) map.set(gid, cls);
    }
  }

  return map;
};

const readCmap = (view: DataView, cmapOffset: number): ReadonlyMap<number, number> => {
  const numSubtables = u16(view, cmapOffset + 2);
  let sub4: Option.Option<number> = Option.none();
  let sub12: Option.Option<number> = Option.none();

  for (let i = 0; i < numSubtables; i += 1) {
    const rec = cmapOffset + 4 + i * 8;
    const platform = u16(view, rec);
    const encoding = u16(view, rec + 2);
    const offset = cmapOffset + u32(view, rec + 4);
    const format = u16(view, offset);

    if (format === 12 && (platform === 0 || (platform === 3 && encoding === 10))) {
      sub12 = Option.some(offset);
    }

    if (format === 4 && (platform === 0 || (platform === 3 && encoding === 1))) {
      sub4 = Option.some(offset);
    }
  }

  const cpToGid = new Map<number, number>();

  if (Option.isSome(sub4)) {
    const off = sub4.value;
    const segCount = u16(view, off + 6) / 2;
    const endOff = off + 14;
    const startOff = endOff + segCount * 2 + 2;
    const deltaOff = startOff + segCount * 2;
    const rangeOff = deltaOff + segCount * 2;

    for (let s = 0; s < segCount; s += 1) {
      const end = u16(view, endOff + s * 2);
      const start = u16(view, startOff + s * 2);
      const delta = i16(view, deltaOff + s * 2);
      const ro = u16(view, rangeOff + s * 2);

      if (start === 0xffff) break;

      for (let cp = start; cp <= end; cp += 1) {
        let gid = 0;

        if (ro === 0) {
          gid = (cp + delta) & 0xffff;
        } else {
          const addr = rangeOff + s * 2 + ro + (cp - start) * 2;

          gid = u16(view, addr);

          if (gid !== 0) gid = (gid + delta) & 0xffff;
        }

        if (gid !== 0) cpToGid.set(cp, gid);
      }
    }
  }

  if (Option.isSome(sub12)) {
    const off = sub12.value;
    const nGroups = u32(view, off + 12);

    for (let g = 0; g < nGroups; g += 1) {
      const rec = off + 16 + g * 12;
      const start = u32(view, rec);
      const end = u32(view, rec + 4);
      const startGid = u32(view, rec + 8);

      for (let cp = start; cp <= end; cp += 1) cpToGid.set(cp, startGid + (cp - start));
    }
  }

  return cpToGid;
};

const featureLookups = (
  bytes: Uint8Array,
  view: DataView,
  tableOffset: number,
  featureTag: string,
): ReadonlyArray<number> => {
  const featureListOffset = tableOffset + u16(view, tableOffset + 6);
  const featureCount = u16(view, featureListOffset);
  const lookups = new Set<number>();

  for (let i = 0; i < featureCount; i += 1) {
    const rec = featureListOffset + 2 + i * 6;

    if (tagAt(bytes, rec) !== featureTag) continue;

    const featureOffset = featureListOffset + u16(view, rec + 4);
    const lookupCount = u16(view, featureOffset + 2);

    for (let j = 0; j < lookupCount; j += 1) {
      lookups.add(u16(view, featureOffset + 4 + j * 2));
    }
  }

  return [...lookups];
};

const readLigatures = (
  bytes: Uint8Array,
  view: DataView,
  gsubOffset: number,
): ReadonlyArray<ReadonlyArray<number>> => {
  const lookupListOffset = gsubOffset + u16(view, gsubOffset + 8);
  const out: Array<ReadonlyArray<number>> = [];

  for (const lookupIndex of featureLookups(bytes, view, gsubOffset, "liga")) {
    const lookupOffset = lookupListOffset + u16(view, lookupListOffset + 2 + lookupIndex * 2);
    const lookupType = u16(view, lookupOffset);

    if (lookupType !== 4) continue;

    const subCount = u16(view, lookupOffset + 4);

    for (let s = 0; s < subCount; s += 1) {
      const subOffset = lookupOffset + u16(view, lookupOffset + 6 + s * 2);
      const coverage = readCoverage(view, subOffset + u16(view, subOffset + 2));
      const setCount = u16(view, subOffset + 4);

      for (let i = 0; i < setCount; i += 1) {
        const firstGid = coverage[i];

        if (firstGid === undefined) continue;

        const setOffset = subOffset + u16(view, subOffset + 6 + i * 2);
        const ligCount = u16(view, setOffset);

        for (let k = 0; k < ligCount; k += 1) {
          const ligOffset = setOffset + u16(view, setOffset + 2 + k * 2);
          const ligGid = u16(view, ligOffset);
          const compCount = u16(view, ligOffset + 2);
          const entry: Array<number> = [ligGid, firstGid];

          for (let c = 0; c < compCount - 1; c += 1) {
            entry.push(u16(view, ligOffset + 4 + c * 2));
          }

          out.push(entry);
        }
      }
    }
  }

  return out;
};

const readKerning = (
  bytes: Uint8Array,
  view: DataView,
  gposOffset: number,
  reachableGids: ReadonlySet<number>,
): Kerning => {
  const lookupListOffset = gposOffset + u16(view, gposOffset + 8);
  const directKern: Array<number> = [];
  const classKerns: Array<ClassKernTable> = [];

  for (const lookupIndex of featureLookups(bytes, view, gposOffset, "kern")) {
    const lookupOffset = lookupListOffset + u16(view, lookupListOffset + 2 + lookupIndex * 2);
    const lookupType = u16(view, lookupOffset);
    const subCount = u16(view, lookupOffset + 4);

    for (let s = 0; s < subCount; s += 1) {
      let subOffset = lookupOffset + u16(view, lookupOffset + 6 + s * 2);
      let effectiveType = lookupType;

      if (lookupType === 9) {
        effectiveType = u16(view, subOffset + 2);
        subOffset += u32(view, subOffset + 4);
      }

      if (effectiveType !== 2) continue;

      const format = u16(view, subOffset);
      const coverage = readCoverage(view, subOffset + u16(view, subOffset + 2));
      const vf1 = u16(view, subOffset + 4);
      const vf2 = u16(view, subOffset + 6);

      if (vf1 !== 4 || vf2 !== 0) {
        throw new Error(`Unsupported GPOS PairPos valueFormat (${vf1}, ${vf2})`);
      }

      if (format === 1) {
        const pairSetCount = u16(view, subOffset + 8);

        for (let i = 0; i < pairSetCount; i += 1) {
          const g1 = coverage[i];

          if (g1 === undefined || !reachableGids.has(g1)) continue;

          const psOffset = subOffset + u16(view, subOffset + 10 + i * 2);
          const count = u16(view, psOffset);

          for (let p = 0; p < count; p += 1) {
            const g2 = u16(view, psOffset + 2 + p * 4);
            const value = i16(view, psOffset + 2 + p * 4 + 2);

            if (value !== 0 && reachableGids.has(g2)) directKern.push(g1, g2, value);
          }
        }
      } else if (format === 2) {
        const cov = Arr.filter(coverage, (gid) => reachableGids.has(gid));

        if (cov.length === 0) continue;

        const c1Map = readClassDef(view, subOffset + u16(view, subOffset + 8));
        const c2Map = readClassDef(view, subOffset + u16(view, subOffset + 10));
        const c1Count = u16(view, subOffset + 12);
        const c2Count = u16(view, subOffset + 14);
        const usedC1 = new Set<number>([0]);
        const usedC2 = new Set<number>([0]);
        const c1Flat: Array<number> = [];
        const c2Flat: Array<number> = [];

        for (const [gid, cls] of c1Map) {
          if (reachableGids.has(gid)) {
            usedC1.add(cls);
            c1Flat.push(gid, cls);
          }
        }

        for (const [gid, cls] of c2Map) {
          if (reachableGids.has(gid)) {
            usedC2.add(cls);
            c2Flat.push(gid, cls);
          }
        }

        const pairs: Array<number> = [];

        for (let i = 0; i < c1Count; i += 1) {
          if (!usedC1.has(i)) continue;

          for (let j = 0; j < c2Count; j += 1) {
            if (!usedC2.has(j)) continue;

            const value = i16(view, subOffset + 16 + (i * c2Count + j) * 2);

            if (value !== 0) pairs.push(i, j, value);
          }
        }

        if (pairs.length > 0) classKerns.push({ cov, c1: c1Flat, c2: c2Flat, pairs });
      }
    }
  }

  return { directKern, classKerns };
};

/** How far each glyph's ink reaches past its advance. A glyph without an outline has none. */
const readOverhangs = (
  view: DataView,
  directory: ReadonlyMap<string, number>,
  advances: ReadonlyArray<readonly [gid: number, advance: number]>,
): ReadonlyArray<number> => {
  const longOffsets = i16(view, requireTable(directory, "head") + 50) === 1;
  const loca = requireTable(directory, "loca");
  const glyf = requireTable(directory, "glyf");

  const outlineAt = (gid: number): number =>
    longOffsets ? u32(view, loca + gid * 4) : u16(view, loca + gid * 2) * 2;

  return Arr.flatMap(advances, ([gid, advance]) => {
    const start = outlineAt(gid);

    if (start === outlineAt(gid + 1)) return [];

    const overhang = i16(view, glyf + start + 6) - advance;

    return overhang > 0 ? [gid, overhang] : [];
  });
};

const extractFaceMetrics = (bytes: Uint8Array): FontFaceMetrics => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const directory = parseTableDirectory(bytes, view);
  const numHMetrics = u16(view, requireTable(directory, "hhea") + 34);
  const hmtxOffset = requireTable(directory, "hmtx");

  const advanceOf = (gid: number): number =>
    u16(view, hmtxOffset + Math.min(gid, numHMetrics - 1) * 4);

  const cpToGid = readCmap(view, requireTable(directory, "cmap"));
  const ligatures = readLigatures(bytes, view, requireTable(directory, "GSUB"));

  const reachableGids = new Set([
    ...cpToGid.values(),
    ...Arr.flatMap(ligatures, (ligature) => ligature.slice(0, 1)),
  ]);

  const advances = Arr.map(
    [...reachableGids].sort((a, b) => a - b),
    (gid) => [gid, advanceOf(gid)] as const,
  );

  return {
    unitsPerEm: u16(view, requireTable(directory, "head") + 18),
    cmap: [...cpToGid].sort(([a], [b]) => a - b).flat(),
    advances: advances.flat(),
    overhangs: readOverhangs(view, directory, advances),
    ligatures,
    ...readKerning(bytes, view, requireTable(directory, "GPOS"), reachableGids),
  };
};

export const buildSerifMetrics = (fonts: FontBytes) => {
  const { buffer, byteLength, byteOffset } = fonts.mono;
  const view = new DataView(buffer, byteOffset, byteLength);
  const directory = parseTableDirectory(fonts.mono, view);
  const inMono = readCmap(view, requireTable(directory, "cmap"));
  const regular = extractFaceMetrics(fonts.regular);

  return {
    /** Every DejaVu Sans Mono glyph has the same advance: the first one speaks for all. */
    monoAdvanceEm:
      u16(view, requireTable(directory, "hmtx")) / u16(view, requireTable(directory, "head") + 18),
    /** Code points only the serif has: code borrows them, as prose borrows from the mono. */
    onlySerif: Arr.filter(
      Arr.map(Arr.chunksOf(regular.cmap, 2), ([point]) => point),
      (point) => !inMono.has(point),
    ),
    regular,
    bold: extractFaceMetrics(fonts.bold),
  };
};

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  const fonts = yield* Effect.all(
    {
      regular: fs.readFile(FONT_FILES.serifRegular),
      bold: fs.readFile(FONT_FILES.serifBold),
      mono: fs.readFile(FONT_FILES.monoRegular),
    },
    { concurrency: 1 },
  );

  const text = yield* jsonText(buildSerifMetrics(fonts));

  // One list per line keeps a font update readable as a diff.
  yield* fs.writeFileString(OUTPUT_PATH, `${Str.replaceAll('],"', '],\n"')(text)}\n`);
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
}
