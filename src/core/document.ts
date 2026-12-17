import { randomBytes } from "node:crypto";
import { Option, pipe, Predicate, Result } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { unprocessable } from "./errors.ts";
import { canonicalJson } from "./ids.ts";

/** E-ink palette: the only paint values a figure may use. */
export type Paint = "black" | "gray" | "white" | "none";

/**
 * A small editable vector drawing attached to a section. Only these validated
 * primitives exist: no raw SVG, no styles, no hrefs, no files or URLs.
 * Coordinates are figure pixels with the origin at the top-left corner.
 * @public named by the source a caller publishes, though nothing here imports it by name.
 */
export type Shape =
  | {
      readonly type: "rect";
      readonly id?: string | undefined;
      readonly x: number;
      readonly y: number;
      readonly width: number;
      readonly height: number;
      readonly fill?: Paint | undefined;
      readonly stroke?: Paint | undefined;
      readonly strokeWidth?: number | undefined;
      readonly radius?: number | undefined;
      readonly dashed?: boolean | undefined;
    }
  | {
      readonly type: "ellipse";
      readonly id?: string | undefined;
      readonly cx: number;
      readonly cy: number;
      readonly rx: number;
      readonly ry: number;
      readonly fill?: Paint | undefined;
      readonly stroke?: Paint | undefined;
      readonly strokeWidth?: number | undefined;
      readonly dashed?: boolean | undefined;
    }
  | {
      readonly type: "line";
      readonly id?: string | undefined;
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
      readonly stroke?: Paint | undefined;
      readonly strokeWidth?: number | undefined;
      readonly dashed?: boolean | undefined;
      readonly arrow?: "none" | "start" | "end" | "both" | undefined;
    }
  | {
      readonly type: "text";
      readonly id?: string | undefined;
      readonly x: number;
      readonly y: number;
      readonly text: string;
      readonly size?: number | undefined;
      readonly weight?: "normal" | "bold" | undefined;
      readonly anchor?: "start" | "middle" | "end" | undefined;
      readonly fill?: Paint | undefined;
    };

export interface Figure {
  readonly width: number;
  readonly height: number;
  readonly caption?: string | undefined;
  readonly shapes: readonly Shape[];
}

/** Editable source of a document: an ordered list of sections with stable ids. */
export interface Section {
  readonly id: string;
  readonly title: string;
  /** Markdown subset: #/##/### headings, paragraphs, - or 1. lists, ``` code, ![alt](annotation:<id>) images. */
  readonly body: string;
  /** Optional vector drawing rendered above the body. */
  readonly figure?: Figure;
}

/** Document-level typography, fixed when a document is first published. */
export const TYPEFACES = ["mono", "serif"] as const;

export type Typeface = (typeof TYPEFACES)[number];

export const DEFAULT_TYPEFACE: Typeface = "mono";

export interface DocSource {
  readonly title: string;
  readonly sections: readonly Section[];
  readonly typeface?: Typeface;
}

export const typefaceOf = (source: Pick<DocSource, "typeface">): Typeface =>
  source.typeface ?? DEFAULT_TYPEFACE;

export const parseTypeface = (
  input: { readonly typeface?: unknown },
  field = "typeface",
): Option.Option<Typeface> => {
  const raw = input.typeface;

  if (raw === undefined || raw === null) return Option.none();

  if (raw === "mono" || raw === "serif") return Option.some(raw);

  return unprocessable("invalid_source", `${field} must be "mono" or "serif"`);
};

export const withTypeface = (source: DocSource, typeface: Option.Option<Typeface>): DocSource =>
  Option.match(typeface, {
    onNone: () => source,
    onSome: (value) => ({ ...source, typeface: value }),
  });

export type Block =
  | { readonly type: "heading"; readonly level: 1 | 2 | 3; readonly text: string }
  | { readonly type: "paragraph"; readonly text: string }
  | { readonly type: "list"; readonly ordered: boolean; readonly items: readonly string[] }
  | { readonly type: "code"; readonly text: string }
  | { readonly type: "image"; readonly annotationId: string; readonly alt: string };

const SECTION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const MAX_SECTIONS = 200;

const MAX_BODY = 50_000;

const MAX_TITLE = 200;

/** `![](annotation:…)` blocks per section: each one embeds a full PNG in the render. */
export const MAX_IMAGES_PER_SECTION = 4;

export const FIGURE_LIMITS = {
  /** Fits inside the Nomad page margins (1404 - 2 * 72). */
  maxWidth: 1260,
  maxHeight: 1600,
  minSide: 20,
  maxShapes: 200,
  maxTextLength: 120,
  maxTotalText: 4_000,
  maxStrokeWidth: 16,
  maxRadius: 80,
  minFontSize: 12,
  maxFontSize: 96,
} as const;

const PAINTS: ReadonlyArray<Paint> = ["black", "gray", "white", "none"];

/** Validates a figure: closed set of shapes and keys, finite in-bounds numbers, short plain text. */
export const normalizeFigure = (raw: unknown, field: string): Figure => {
  // Typed explicitly, so that TypeScript narrows after a check that calls it.
  const bad: (msg: string) => never = (msg) => unprocessable("invalid_figure", `${field}: ${msg}`);

  if (!Predicate.isObject(raw)) return bad("must be an object");

  const only = (o: Record<string, unknown>, keys: readonly string[], where: string) => {
    for (const k of Rec.keys(o)) if (!keys.includes(k)) bad(`${where} has unknown key "${k}"`);
  };

  only(raw, ["width", "height", "caption", "shapes"], "figure");
  const L = FIGURE_LIMITS;

  const int = (v: unknown, where: string, min: number, max: number): number => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max)
      return bad(`${where} must be an integer in [${min}, ${max}]`);

    return v;
  };

  const width = int(raw.width, "width", L.minSide, L.maxWidth);
  const height = int(raw.height, "height", L.minSide, L.maxHeight);

  const num = (v: unknown, where: string, min: number, max: number): number => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max)
      return bad(`${where} must be a number in [${min}, ${max}]`);

    return Math.round(v * 10) / 10;
  };

  const X = (v: unknown, where: string) => num(v, where, 0, width);
  const Y = (v: unknown, where: string) => num(v, where, 0, height);

  const paint = (v: unknown, where: string): Paint | undefined => {
    if (v === undefined) return undefined;

    return Option.getOrElse(
      Arr.findFirst(PAINTS, (p) => p === v),
      () => bad(`${where} must be one of black, gray, white, none`),
    );
  };

  const optBool = (v: unknown, where: string) => {
    if (v === undefined) return undefined;

    if (typeof v !== "boolean") bad(`${where} must be a boolean`);

    return v;
  };

  /** One of `values`, or none when the key is left out. */
  const optEnum = <T extends string>(
    v: unknown,
    where: string,
    values: readonly T[],
  ): Option.Option<T> => {
    if (v === undefined) return Option.none();

    return Option.match(
      Arr.findFirst(values, (value) => value === v),
      {
        onNone: () => bad(`${where} must be one of ${Arr.join(values, ", ")}`),
        onSome: Option.some,
      },
    );
  };

  const optId = (v: unknown, where: string) => {
    if (v === undefined) return undefined;

    if (typeof v !== "string" || !SECTION_ID.test(v)) bad(`${where} must match ${SECTION_ID}`);

    return v;
  };

  const text = (v: unknown, where: string, max: number) => {
    if (typeof v !== "string" || v.length === 0 || v.length > max)
      return bad(`${where} must be 1-${max} characters`);

    // Plain single-line text only: control characters would break the layout.
    if (/[\u0000-\u001f\u007f]/.test(v)) bad(`${where} must not contain control characters`);

    return v;
  };

  const strokeW = (v: unknown, where: string) =>
    v === undefined ? undefined : num(v, where, 0, L.maxStrokeWidth);

  const drop = <T extends Record<string, unknown>>(o: T): T =>
    // SAFETY: only members whose value is undefined go, and every such member is optional in the
    // figure and shape types `drop` builds, so what remains is still a T.
    Rec.fromEntries(Arr.filter(Rec.toEntries(o), ([, v]) => v !== undefined)) as T;

  if (!Array.isArray(raw.shapes)) return bad("shapes must be an array");

  if (raw.shapes.length > L.maxShapes) bad(`at most ${L.maxShapes} shapes`);
  let totalText = 0;

  const shapes = raw.shapes.map((s, i): Shape => {
    const w = `shapes[${i}]`;

    if (!Predicate.isObject(s)) return bad(`${w} must be an object`);

    switch (s.type) {
      case "rect": {
        only(
          s,
          [
            "type",
            "id",
            "x",
            "y",
            "width",
            "height",
            "fill",
            "stroke",
            "strokeWidth",
            "radius",
            "dashed",
          ],
          w,
        );
        const x = X(s.x, `${w}.x`);
        const y = Y(s.y, `${w}.y`);
        const rw = num(s.width, `${w}.width`, 1, width - x);
        const rh = num(s.height, `${w}.height`, 1, height - y);

        return drop({
          type: "rect" as const,
          id: optId(s.id, `${w}.id`),
          x,
          y,
          width: rw,
          height: rh,
          fill: paint(s.fill, `${w}.fill`),
          stroke: paint(s.stroke, `${w}.stroke`),
          strokeWidth: strokeW(s.strokeWidth, `${w}.strokeWidth`),
          radius: s.radius === undefined ? undefined : num(s.radius, `${w}.radius`, 0, L.maxRadius),
          dashed: optBool(s.dashed, `${w}.dashed`),
        });
      }

      case "ellipse": {
        only(
          s,
          ["type", "id", "cx", "cy", "rx", "ry", "fill", "stroke", "strokeWidth", "dashed"],
          w,
        );
        const cx = X(s.cx, `${w}.cx`);
        const cy = Y(s.cy, `${w}.cy`);

        return drop({
          type: "ellipse" as const,
          id: optId(s.id, `${w}.id`),
          cx,
          cy,
          rx: num(s.rx, `${w}.rx`, 1, Math.min(cx, width - cx)),
          ry: num(s.ry, `${w}.ry`, 1, Math.min(cy, height - cy)),
          fill: paint(s.fill, `${w}.fill`),
          stroke: paint(s.stroke, `${w}.stroke`),
          strokeWidth: strokeW(s.strokeWidth, `${w}.strokeWidth`),
          dashed: optBool(s.dashed, `${w}.dashed`),
        });
      }

      case "line":
        only(
          s,
          ["type", "id", "x1", "y1", "x2", "y2", "stroke", "strokeWidth", "dashed", "arrow"],
          w,
        );

        return drop({
          type: "line" as const,
          id: optId(s.id, `${w}.id`),
          x1: X(s.x1, `${w}.x1`),
          y1: Y(s.y1, `${w}.y1`),
          x2: X(s.x2, `${w}.x2`),
          y2: Y(s.y2, `${w}.y2`),
          stroke: paint(s.stroke, `${w}.stroke`),
          strokeWidth: strokeW(s.strokeWidth, `${w}.strokeWidth`),
          dashed: optBool(s.dashed, `${w}.dashed`),
          arrow: Option.getOrUndefined(
            optEnum(s.arrow, `${w}.arrow`, ["none", "start", "end", "both"] as const),
          ),
        });
      case "text": {
        only(s, ["type", "id", "x", "y", "text", "size", "weight", "anchor", "fill"], w);
        const t = text(s.text, `${w}.text`, L.maxTextLength);
        totalText += t.length;

        if (totalText > L.maxTotalText)
          bad(`at most ${L.maxTotalText} characters of text per figure`);

        return drop({
          type: "text" as const,
          id: optId(s.id, `${w}.id`),
          x: X(s.x, `${w}.x`),
          y: Y(s.y, `${w}.y`),
          text: t,
          size:
            s.size === undefined
              ? undefined
              : num(s.size, `${w}.size`, L.minFontSize, L.maxFontSize),
          weight: Option.getOrUndefined(
            optEnum(s.weight, `${w}.weight`, ["normal", "bold"] as const),
          ),
          anchor: Option.getOrUndefined(
            optEnum(s.anchor, `${w}.anchor`, ["start", "middle", "end"] as const),
          ),
          fill: paint(s.fill, `${w}.fill`),
        });
      }

      default:
        return bad(`${w}.type must be one of rect, ellipse, line, text`);
    }
  });

  const caption = raw.caption === undefined ? undefined : text(raw.caption, "caption", MAX_TITLE);

  return drop({ width, height, caption, shapes });
};

const asString = (v: unknown, field: string, max: number): string => {
  if (typeof v !== "string") return unprocessable("invalid_source", `${field} must be a string`);

  if (v.length > max)
    return unprocessable("invalid_source", `${field} is longer than ${max} characters`);

  return v;
};

/** Validates agent input and assigns ids to new sections. Existing ids are kept verbatim. */
export const normalizeSource = (title: unknown, sections: unknown): DocSource => {
  const t = Str.trim(asString(title, "title", MAX_TITLE));

  if (t.length === 0) unprocessable("invalid_source", "title must not be empty");

  if (!Arr.isArray(sections) || sections.length === 0) {
    return unprocessable("invalid_source", "sections must be a non-empty array");
  }

  if (sections.length > MAX_SECTIONS)
    unprocessable("invalid_source", `at most ${MAX_SECTIONS} sections`);
  const seen = new Set<string>();

  const out = Arr.map(sections, (raw, i): Section => {
    if (raw === null || typeof raw !== "object")
      return unprocessable("invalid_source", `sections[${i}] must be an object`);

    // SAFETY: `raw` is a non-null object (checked above); an array reads as an object of its
    // indexes, as it always has. The checks below read its members as unknown values.
    const s = raw as Record<string, unknown>;
    let id: string;

    if (s.id === undefined || s.id === null || s.id === "") {
      id = `sec_${randomBytes(5).toString("hex")}`;
    } else {
      id = asString(s.id, `sections[${i}].id`, 64);

      if (!SECTION_ID.test(id))
        unprocessable("invalid_source", `sections[${i}].id must match ${SECTION_ID}`);
    }

    if (seen.has(id)) unprocessable("invalid_source", `duplicate section id ${id}`);
    seen.add(id);

    for (const k of Rec.keys(s)) {
      if (!["id", "title", "body", "figure"].includes(k))
        unprocessable("invalid_source", `sections[${i}] has unknown key "${k}"`);
    }

    const body = asString(s.body ?? "", `sections[${i}].body`, MAX_BODY);
    const images = Arr.filter(parseBody(body), (b) => b.type === "image").length;

    if (images > MAX_IMAGES_PER_SECTION) {
      unprocessable(
        "invalid_source",
        `sections[${i}] embeds ${images} images; at most ${MAX_IMAGES_PER_SECTION} per section`,
      );
    }

    const section: Section = {
      id,
      title: asString(s.title, `sections[${i}].title`, MAX_TITLE),
      body,
    };

    return s.figure === undefined || s.figure === null
      ? section
      : { ...section, figure: normalizeFigure(s.figure, `sections[${i}].figure`) };
  });

  return { title: t, sections: out };
};

const stripInline = (s: string): string =>
  pipe(s, Str.replace(/\*\*(.+?)\*\*/g, "$1"), Str.replace(/`([^`]+)`/g, "$1"), Str.trim);

/** The list `parseBody` is building, until a line that is not an item ends it. */
interface OpenList {
  readonly ordered: boolean;
  readonly items: string[];
}

export const parseBody = (body: string): Block[] => {
  const blocks: Block[] = [];
  const lines = Str.split(Str.replace(body, /\r\n?/g, "\n"), "\n");
  let para: string[] = [];
  let list: Option.Option<OpenList> = Option.none();

  const flush = () => {
    if (para.length > 0) blocks.push({ type: "paragraph", text: stripInline(Arr.join(para, " ")) });

    if (Option.isSome(list))
      blocks.push({ type: "list", ordered: list.value.ordered, items: list.value.items });
    para = [];
    list = Option.none();
  };

  /** The line at `i`, which the loops below only ask for while `i` is in range. */
  const at = (i: number): string => lines[i] ?? "";

  for (let i = 0; i < lines.length; i++) {
    const line = at(i);

    if (/^```/.test(Str.trim(line))) {
      flush();
      const code: string[] = [];

      for (i++; i < lines.length && !/^```/.test(Str.trim(at(i))); i++) code.push(at(i));
      blocks.push({ type: "code", text: Arr.join(code, "\n") });
      continue;
    }

    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    const image = /^!\[([^\]]*)\]\(annotation:([A-Za-z0-9_-]+)\)\s*$/.exec(Str.trim(line));
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    const item = bullet ?? numbered;

    if (Str.trim(line) === "") flush();
    else if (heading !== null) {
      flush();
      blocks.push({
        type: "heading",
        // SAFETY: the pattern matches one to three hashes, so the length is 1, 2 or 3.
        level: (heading[1] ?? "#").length as 1 | 2 | 3,
        text: stripInline(heading[2] ?? ""),
      });
    } else if (image !== null) {
      flush();
      blocks.push({ type: "image", alt: image[1] ?? "", annotationId: image[2] ?? "" });
    } else if (item !== null) {
      const ordered = numbered !== null;

      if (para.length > 0 || Option.exists(list, (open) => open.ordered !== ordered)) flush();
      const open = Option.getOrElse(list, (): OpenList => ({ ordered, items: [] }));
      open.items.push(stripInline(item[1] ?? ""));
      list = Option.some(open);
    } else {
      if (Option.isSome(list)) flush();
      para.push(Str.trim(line));
    }
  }

  flush();

  return blocks;
};

export interface Conflict {
  /** The section in conflict; "*" when the merged document as a whole is invalid. */
  readonly sectionId: string;
  readonly reason:
    | "both_changed"
    | "changed_here_deleted_there"
    | "deleted_here_changed_there"
    /** Disjoint deletions would leave no section. */
    | "merge_empty"
    /** Disjoint additions would exceed the section limit. */
    | "merge_too_many_sections";
}

const same = (a: Section, b: Section) =>
  a.title === b.title &&
  a.body === b.body &&
  canonicalJson(a.figure ?? null) === canonicalJson(b.figure ?? null);

/**
 * Section-level three-way merge. `base` is the revision the agent started from,
 * `current` the latest stored revision, `ours` the agent's proposal.
 */
export const merge3 = (
  base: DocSource,
  current: DocSource,
  ours: DocSource,
):
  | { readonly ok: true; readonly source: DocSource }
  | { readonly ok: false; readonly conflicts: Conflict[] } => {
  const B = new Map(Arr.map(base.sections, (s) => [s.id, s] as const));
  const C = new Map(Arr.map(current.sections, (s) => [s.id, s] as const));
  const U = new Map(Arr.map(ours.sections, (s) => [s.id, s] as const));
  const result = new Map<string, Section>();
  const conflicts: Conflict[] = [];
  const ids = new Set([...U.keys(), ...C.keys(), ...B.keys()]);

  for (const id of ids) {
    const b = B.get(id);
    const c = C.get(id);
    const u = U.get(id);

    if (u !== undefined && c !== undefined) {
      if (same(u, c) || (b !== undefined && same(c, b))) result.set(id, u);
      else if (b !== undefined && same(u, b)) result.set(id, c);
      else conflicts.push({ sectionId: id, reason: "both_changed" });
    } else if (u !== undefined) {
      if (b === undefined) result.set(id, u);
      else if (!same(u, b)) conflicts.push({ sectionId: id, reason: "changed_here_deleted_there" });
    } else if (c !== undefined) {
      if (b === undefined) result.set(id, c);
      else if (!same(c, b)) conflicts.push({ sectionId: id, reason: "deleted_here_changed_there" });
    }
  }

  if (conflicts.length > 0) return { ok: false, conflicts };

  // Order follows whichever side reordered; if only `current` moved sections, keep its order.
  const common = (d: DocSource) =>
    Arr.join(
      Arr.filter(
        Arr.map(d.sections, (s) => s.id),
        (id) => B.has(id) && U.has(id),
      ),
      "\n",
    );

  const oursReordered = common(ours) !== common(base);
  const primary = oursReordered ? ours : current;
  const secondary = oursReordered ? current : ours;

  const order = Arr.filter(
    Arr.map(primary.sections, (s) => s.id),
    (id) => result.has(id),
  );

  for (const s of secondary.sections)
    if (result.has(s.id) && !order.includes(s.id)) order.push(s.id);

  // Each side is valid on its own; their union may not be.
  if (order.length === 0)
    return { ok: false, conflicts: [{ sectionId: "*", reason: "merge_empty" }] };

  if (order.length > MAX_SECTIONS)
    return { ok: false, conflicts: [{ sectionId: "*", reason: "merge_too_many_sections" }] };
  const title = ours.title !== base.title ? ours.title : current.title;
  const typeface = Option.fromUndefinedOr(current.typeface ?? base.typeface ?? ours.typeface);

  const mergedSections = Arr.filterMap(order, (id) =>
    Option.match(Option.fromUndefinedOr(result.get(id)), {
      onNone: () => Result.failVoid,
      onSome: Result.succeed,
    }),
  );

  return { ok: true, source: withTypeface({ title, sections: mergedSections }, typeface) };
};
