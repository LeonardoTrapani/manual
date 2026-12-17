import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  merge3,
  normalizeFigure,
  normalizeSource,
  parseBody,
  type DocSource,
} from "../src/core/document.ts";
import { Option } from "effect";
import { pngInfo } from "../src/render/png.ts";
import { escapeXml, figureSvg } from "../src/render/figure.ts";
import { layoutSection, RENDER_LIMITS, wrap } from "../src/render/render.ts";
import { renderSectionPng } from "./fixtures/node/resvg.ts";
import { assertGlyphsDrawn, GLYPH_SECTION } from "./fixtures/textInk.ts";

const doc = (sections: [string, string][], title = "T"): DocSource => ({
  title,
  sections: sections.map(([id, body]) => ({ id, title: id, body })),
});

describe("document model", () => {
  it("parses the Markdown subset into blocks", () => {
    const blocks = parseBody(
      "# Title\npara one\ncontinues\n\n- a\n- **b**\n1. x\n```\ncode\n```\n![sketch](annotation:ann_1)",
    );

    assert.deepEqual(blocks, [
      { type: "heading", level: 1, text: "Title" },
      { type: "paragraph", text: "para one continues" },
      { type: "list", ordered: false, items: ["a", "b"] },
      { type: "list", ordered: true, items: ["x"] },
      { type: "code", text: "code" },
      { type: "image", alt: "sketch", annotationId: "ann_1" },
    ]);
  });

  it("assigns ids to new sections, keeps existing ones, rejects duplicates and bad ids", () => {
    const s = normalizeSource("Doc", [
      { id: "keep", title: "a", body: "" },
      { title: "b", body: "" },
    ]);

    assert.equal(s.sections[0]!.id, "keep");
    assert.match(s.sections[1]!.id, /^sec_[0-9a-f]{10}$/);
    assert.throws(
      () =>
        normalizeSource("Doc", [
          { id: "x", title: "", body: "" },
          { id: "x", title: "", body: "" },
        ]),
      /duplicate/,
    );
    assert.throws(
      () => normalizeSource("Doc", [{ id: "../x", title: "", body: "" }]),
      /must match/,
    );
    assert.throws(() => normalizeSource("", [{ title: "", body: "" }]), /title/);
    assert.throws(() => normalizeSource("Doc", []), /non-empty/);
  });

  it("three-way merge: disjoint edits merge, overlapping edits conflict", () => {
    const base = doc([
      ["a", "1"],
      ["b", "1"],
      ["c", "1"],
    ]);

    const current = doc([
      ["a", "2"],
      ["b", "1"],
      ["c", "1"],
    ]);

    const ours = doc([
      ["a", "1"],
      ["b", "3"],
      ["c", "1"],
      ["d", "new"],
    ]);

    const m = merge3(base, current, ours);
    assert.ok(m.ok);
    assert.deepEqual(
      m.source.sections.map((s) => [s.id, s.body]),
      [
        ["a", "2"],
        ["b", "3"],
        ["c", "1"],
        ["d", "new"],
      ],
    );

    const clash = merge3(
      base,
      current,
      doc([
        ["a", "9"],
        ["b", "1"],
        ["c", "1"],
      ]),
    );

    assert.deepEqual(clash, { ok: false, conflicts: [{ sectionId: "a", reason: "both_changed" }] });

    const delVsEdit = merge3(
      base,
      current,
      doc([
        ["b", "1"],
        ["c", "1"],
      ]),
    );

    assert.deepEqual(delVsEdit, {
      ok: false,
      conflicts: [{ sectionId: "a", reason: "deleted_here_changed_there" }],
    });

    const cleanDelete = merge3(
      base,
      current,
      doc([
        ["a", "1"],
        ["b", "1"],
      ]),
    );

    assert.ok(cleanDelete.ok);
    assert.deepEqual(
      cleanDelete.source.sections.map((s) => s.id),
      ["a", "b"],
    );
  });

  it("three-way merge: disjoint changes whose union is not a valid document conflict instead of being stored", () => {
    const base = doc([
      ["a", "1"],
      ["b", "1"],
    ]);

    const empty = merge3(base, doc([["b", "1"]]), doc([["a", "1"]]));
    assert.deepEqual(empty, { ok: false, conflicts: [{ sectionId: "*", reason: "merge_empty" }] });

    const many = (prefix: string) =>
      Array.from({ length: 150 }, (_, i): [string, string] => [`${prefix}${i}`, "x"]);

    const tooMany = merge3(
      base,
      doc([["a", "1"], ["b", "1"], ...many("c")]),
      doc([["a", "1"], ["b", "1"], ...many("u")]),
    );

    assert.deepEqual(tooMany, {
      ok: false,
      conflicts: [{ sectionId: "*", reason: "merge_too_many_sections" }],
    });

    const fits = merge3(
      base,
      doc([["a", "1"], ["b", "1"], ...many("c").slice(0, 99)]),
      doc([["a", "1"], ["b", "1"], ...many("u").slice(0, 99)]),
    );

    assert.ok(fits.ok);
    assert.equal(fits.source.sections.length, 200);
  });

  it("three-way merge keeps the other side's reorder when we did not reorder", () => {
    const base = doc([
      ["a", "1"],
      ["b", "1"],
      ["c", "1"],
    ]);

    const current = doc([
      ["c", "1"],
      ["a", "1"],
      ["b", "1"],
    ]);

    const ours = doc([
      ["a", "1"],
      ["b", "2"],
      ["c", "1"],
    ]);

    const m = merge3(base, current, ours);
    assert.ok(m.ok);
    assert.deepEqual(
      m.source.sections.map((s) => [s.id, s.body]),
      [
        ["c", "1"],
        ["a", "1"],
        ["b", "2"],
      ],
    );
  });

  it("wraps monospace text without exceeding the column budget", () => {
    const lines = wrap("aaaa bbbb cccc dddddddddddddddd", 8);
    assert.deepEqual(lines, ["aaaa", "bbbb", "cccc", "dddddddd", "dddddddd"]);
    assert.ok(lines.every((l) => l.length <= 8));
  });
});

describe("figures: validated vector primitives only", () => {
  const fig = (shapes: unknown[], extra: Record<string, unknown> = {}) => ({
    width: 400,
    height: 300,
    shapes,
    ...extra,
  });

  const rect = { type: "rect", x: 10, y: 10, width: 100, height: 50 };

  it("accepts rect, ellipse, line and text and keeps them verbatim", () => {
    const f = normalizeFigure(
      fig(
        [
          { ...rect, id: "total", fill: "black", stroke: "none", radius: 4, dashed: true },
          { type: "ellipse", cx: 200, cy: 150, rx: 40, ry: 20, fill: "gray" },
          { type: "line", x1: 0, y1: 0, x2: 400, y2: 300, arrow: "end", strokeWidth: 2.5 },
          {
            type: "text",
            x: 200,
            y: 40,
            text: "Total 24.70",
            anchor: "middle",
            weight: "bold",
            fill: "white",
          },
        ],
        { caption: "c" },
      ),
      "f",
    );

    assert.equal(f.shapes.length, 4);
    assert.deepEqual(f.shapes[0], {
      type: "rect",
      id: "total",
      x: 10,
      y: 10,
      width: 100,
      height: 50,
      fill: "black",
      stroke: "none",
      radius: 4,
      dashed: true,
    });
  });

  it("rejects anything outside the closed set: SVG, images, URLs, styles, unknown keys", () => {
    const bad = (f: unknown, re: RegExp) => assert.throws(() => normalizeFigure(f, "f"), re);
    bad(fig([{ type: "image", x: 0, y: 0, href: "file:///etc/passwd" }]), /type must be one of/);
    bad(fig([{ type: "path", d: "M0 0" }]), /type must be one of/);
    bad(fig([{ ...rect, href: "https://example.com/x.png" }]), /unknown key "href"/);
    bad(fig([{ ...rect, style: "fill:url(#x)" }]), /unknown key "style"/);
    bad(fig([rect], { svg: "<svg/>" }), /unknown key "svg"/);
    bad(fig([{ ...rect, fill: "url(#evil)" }]), /fill must be one of/);
    bad(fig([{ ...rect, fill: "red" }]), /fill must be one of/);
    bad(fig([{ type: "text", x: 1, y: 1, text: "a\nb" }]), /control characters/);
    bad(fig([{ type: "text", x: 1, y: 1, text: "x".repeat(121) }]), /1-120 characters/);
    bad(fig([{ ...rect, x: 390, width: 100 }]), /width must be a number/);
    bad(fig([{ ...rect, x: Number.NaN }]), /x must be a number/);
    bad(fig([{ ...rect, y: -1 }]), /y must be a number/);
    bad(fig(Array.from({ length: 201 }, () => rect)), /at most 200 shapes/);
    bad({ width: 5000, height: 300, shapes: [] }, /width must be an integer/);
    bad({ width: 400, height: 1601, shapes: [] }, /height must be an integer/);
    bad(
      fig(Array.from({ length: 40 }, () => ({ type: "text", x: 1, y: 1, text: "y".repeat(120) }))),
      /at most 4000 characters/,
    );
  });

  it("renders only generated markup; text is escaped and clipped to the figure box", () => {
    const f = normalizeFigure(
      fig([{ type: "text", x: 1, y: 20, text: '</text><image href="x"/>&' }]),
      "f",
    );

    const svg = figureSvg(f, { x: 72, y: 100, clipId: "fig" }, (label) => escapeXml(label.text));
    assert.ok(!svg.includes("<image"));
    assert.match(svg, /&lt;\/text&gt;&lt;image href=&quot;x&quot;\/&gt;&amp;/);
    assert.match(svg, /clip-path="url\(#fig\)"/);
  });

  it("sections: unknown keys and too many embedded images are refused at publish time", () => {
    assert.throws(
      () => normalizeSource("D", [{ title: "a", body: "", html: "<b>" }]),
      /unknown key "html"/,
    );
    const body = Array.from({ length: 5 }, () => "![x](annotation:ann_1)").join("\n");
    assert.throws(() => normalizeSource("D", [{ title: "a", body }]), /at most 4 per section/);
    const withFig = normalizeSource("D", [{ id: "s", title: "a", body: "", figure: fig([rect]) }]);
    assert.equal(withFig.sections[0]!.figure!.shapes.length, 1);
  });

  it("merge treats a figure change as a change of its section", () => {
    const base: DocSource = {
      title: "T",
      sections: [
        { id: "a", title: "a", body: "", figure: normalizeFigure(fig([rect]), "f") },
        { id: "b", title: "b", body: "1" },
      ],
    };

    const moved = normalizeFigure(fig([{ ...rect, y: 200 }]), "f");

    const current: DocSource = {
      title: "T",
      sections: [{ ...base.sections[0]!, figure: moved }, base.sections[1]!],
    };

    const ours: DocSource = {
      title: "T",
      sections: [base.sections[0]!, { ...base.sections[1]!, body: "2" }],
    };

    const m = merge3(base, current, ours);
    assert.ok(m.ok);
    assert.deepEqual(m.source.sections[0]!.figure, moved);

    const clash = merge3(base, current, {
      title: "T",
      sections: [
        { ...base.sections[0]!, figure: normalizeFigure(fig([]), "f") },
        base.sections[1]!,
      ],
    });

    assert.deepEqual(clash, { ok: false, conflicts: [{ sectionId: "a", reason: "both_changed" }] });
  });
});

describe("render budget: bounded before rasterizing", () => {
  const pngHeader = (w: number, h: number) => {
    const b = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
    b.writeUInt32BE(13, 8);
    b.write("IHDR", 12, "latin1");
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);

    return new Uint8Array(b);
  };

  const input = (body: string, img: Uint8Array | null = null) => ({
    docTitle: "D",
    documentId: "doc_x",
    revision: 1,
    section: { id: "s", title: "S", body },
    annotationImage: () => img,
  });

  it("a very long body is cut at the height limit with a visible notice", () => {
    const layout = layoutSection(
      input(Array.from({ length: 20_000 }, (_, i) => `line ${i}`).join("\n\n")),
      "Menlo",
    );

    assert.equal(layout.truncated, true);
    assert.ok(layout.height <= RENDER_LIMITS.maxHeight);
    assert.match(layout.svg, /section truncated/);
  });

  it("repeated image references in a stored source embed at most the per-section limit", () => {
    // Sources written before the publish-time check could hold any number of references.
    const body = Array.from({ length: 300 }, () => "![x](annotation:ann_1)").join("\n");
    const layout = layoutSection(input(body, pngHeader(100, 100)), "Menlo");
    assert.equal(layout.embeddedImages, RENDER_LIMITS.maxImages);
    assert.equal(layout.svg.split("<image").length - 1, RENDER_LIMITS.maxImages);
    assert.ok(layout.svg.length < 100_000, "bounded SVG size");
  });

  it("images whose decoded size would exceed the budget are not embedded", () => {
    const layout = layoutSection(input("![big](annotation:ann_1)", pngHeader(5000, 5000)), "Menlo");
    assert.equal(layout.embeddedImages, 0);
    assert.match(layout.svg, /too large to embed/);
    const tall = layoutSection(input("![tall](annotation:ann_1)", pngHeader(200, 30_000)), "Menlo");
    assert.equal(tall.embeddedImages, 1);
    assert.ok(tall.height <= RENDER_LIMITS.maxHeight, "displayed height is scaled down");
  });

  it("the rasterized worst case stays within the pixel cap", () => {
    const png = renderSectionPng(input("x\n\n".repeat(25_000)), {
      fontFile: Option.none(),
      fontFamily: "monospace",
    });

    const info = Option.getOrThrow(pngInfo(png));
    assert.equal(info.width, 1404);
    assert.ok(info.height <= RENDER_LIMITS.maxHeight);
  });

  it("draws text with this machine's monospace font, accented letters and € included", () => {
    const target = { docTitle: "Glyphs", documentId: "doc_glyphs", revision: 1 };

    const png = renderSectionPng(
      { ...target, section: GLYPH_SECTION, annotationImage: () => null },
      { fontFile: Option.none(), fontFamily: "monospace" },
    );

    assertGlyphsDrawn(png, target);
  });
});
