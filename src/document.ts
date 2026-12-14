import { randomBytes } from "node:crypto";
import { unprocessable } from "./errors.ts";

/** Editable source of a document: an ordered list of sections with stable ids. */
export interface Section {
  readonly id: string;
  readonly title: string;
  /** Markdown subset: #/##/### headings, paragraphs, - or 1. lists, ``` code, ![alt](annotation:<id>) images. */
  readonly body: string;
}

export interface DocSource {
  readonly title: string;
  readonly sections: readonly Section[];
}

export type Block =
  | { readonly type: "heading"; readonly level: 1 | 2 | 3; readonly text: string }
  | { readonly type: "paragraph"; readonly text: string }
  | { readonly type: "list"; readonly ordered: boolean; readonly items: readonly string[] }
  | { readonly type: "code"; readonly text: string }
  | { readonly type: "image"; readonly annotationId: string; readonly alt: string };

export const SECTION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_SECTIONS = 200;
const MAX_BODY = 50_000;
const MAX_TITLE = 200;

export interface SectionInput {
  readonly id?: string | undefined;
  readonly title: string;
  readonly body: string;
}

const asString = (v: unknown, field: string, max: number): string => {
  if (typeof v !== "string") return unprocessable("invalid_source", `${field} must be a string`);
  if (v.length > max) return unprocessable("invalid_source", `${field} is longer than ${max} characters`);
  return v;
};

/** Validates agent input and assigns ids to new sections. Existing ids are kept verbatim. */
export const normalizeSource = (title: unknown, sections: unknown): DocSource => {
  const t = asString(title, "title", MAX_TITLE).trim();
  if (t.length === 0) unprocessable("invalid_source", "title must not be empty");
  if (!Array.isArray(sections) || sections.length === 0) {
    return unprocessable("invalid_source", "sections must be a non-empty array");
  }
  if (sections.length > MAX_SECTIONS) unprocessable("invalid_source", `at most ${MAX_SECTIONS} sections`);
  const seen = new Set<string>();
  const out = sections.map((raw, i): Section => {
    if (raw === null || typeof raw !== "object") return unprocessable("invalid_source", `sections[${i}] must be an object`);
    const s = raw as Record<string, unknown>;
    let id: string;
    if (s.id === undefined || s.id === null || s.id === "") {
      id = `sec_${randomBytes(5).toString("hex")}`;
    } else {
      id = asString(s.id, `sections[${i}].id`, 64);
      if (!SECTION_ID.test(id)) unprocessable("invalid_source", `sections[${i}].id must match ${SECTION_ID}`);
    }
    if (seen.has(id)) unprocessable("invalid_source", `duplicate section id ${id}`);
    seen.add(id);
    return {
      id,
      title: asString(s.title, `sections[${i}].title`, MAX_TITLE),
      body: asString(s.body ?? "", `sections[${i}].body`, MAX_BODY),
    };
  });
  return { title: t, sections: out };
};

const stripInline = (s: string): string => s.replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").trim();

export const parseBody = (body: string): Block[] => {
  const blocks: Block[] = [];
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  let para: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  const flush = () => {
    if (para.length > 0) blocks.push({ type: "paragraph", text: stripInline(para.join(" ")) });
    if (list) blocks.push({ type: "list", ordered: list.ordered, items: list.items });
    para = [];
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^```/.test(line.trim())) {
      flush();
      const code: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]!.trim()); i++) code.push(lines[i]!);
      blocks.push({ type: "code", text: code.join("\n") });
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    const image = /^!\[([^\]]*)\]\(annotation:([A-Za-z0-9_-]+)\)\s*$/.exec(line.trim());
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (line.trim() === "") flush();
    else if (heading) {
      flush();
      blocks.push({ type: "heading", level: heading[1]!.length as 1 | 2 | 3, text: stripInline(heading[2]!) });
    } else if (image) {
      flush();
      blocks.push({ type: "image", alt: image[1]!, annotationId: image[2]! });
    } else if (bullet || numbered) {
      const ordered = Boolean(numbered);
      if (para.length > 0 || (list && list.ordered !== ordered)) flush();
      list ??= { ordered, items: [] };
      list.items.push(stripInline((bullet ?? numbered)![1]!));
    } else {
      if (list) flush();
      para.push(line.trim());
    }
  }
  flush();
  return blocks;
};

export interface Conflict {
  readonly sectionId: string;
  readonly reason: "both_changed" | "changed_here_deleted_there" | "deleted_here_changed_there";
}

const same = (a: Section, b: Section) => a.title === b.title && a.body === b.body;

/**
 * Section-level three-way merge. `base` is the revision the agent started from,
 * `current` the latest stored revision, `ours` the agent's proposal.
 */
export const merge3 = (
  base: DocSource,
  current: DocSource,
  ours: DocSource,
): { readonly ok: true; readonly source: DocSource } | { readonly ok: false; readonly conflicts: Conflict[] } => {
  const B = new Map(base.sections.map((s) => [s.id, s]));
  const C = new Map(current.sections.map((s) => [s.id, s]));
  const U = new Map(ours.sections.map((s) => [s.id, s]));
  const result = new Map<string, Section>();
  const conflicts: Conflict[] = [];
  const ids = new Set([...U.keys(), ...C.keys(), ...B.keys()]);
  for (const id of ids) {
    const b = B.get(id);
    const c = C.get(id);
    const u = U.get(id);
    if (u && c) {
      if (same(u, c) || (b && same(c, b))) result.set(id, u);
      else if (b && same(u, b)) result.set(id, c);
      else conflicts.push({ sectionId: id, reason: "both_changed" });
    } else if (u && !c) {
      if (!b) result.set(id, u);
      else if (!same(u, b)) conflicts.push({ sectionId: id, reason: "changed_here_deleted_there" });
    } else if (!u && c) {
      if (!b) result.set(id, c);
      else if (!same(c, b)) conflicts.push({ sectionId: id, reason: "deleted_here_changed_there" });
    }
  }
  if (conflicts.length > 0) return { ok: false, conflicts };
  // Order follows whichever side reordered; if only `current` moved sections, keep its order.
  const common = (d: DocSource) => d.sections.map((s) => s.id).filter((id) => B.has(id) && U.has(id)).join("\n");
  const oursReordered = common(ours) !== common(base);
  const primary = oursReordered ? ours : current;
  const secondary = oursReordered ? current : ours;
  const order = primary.sections.map((s) => s.id).filter((id) => result.has(id));
  for (const s of secondary.sections) if (result.has(s.id) && !order.includes(s.id)) order.push(s.id);
  const title = ours.title !== base.title ? ours.title : current.title;
  return { ok: true, source: { title, sections: order.map((id) => result.get(id)!) } };
};
