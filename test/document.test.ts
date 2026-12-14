import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { merge3, normalizeSource, parseBody, type DocSource } from "../src/document.ts";
import { wrap } from "../src/render.ts";

const doc = (sections: [string, string][], title = "T"): DocSource => ({
  title,
  sections: sections.map(([id, body]) => ({ id, title: id, body })),
});

describe("document model", () => {
  it("parses the Markdown subset into blocks", () => {
    const blocks = parseBody("# Title\npara one\ncontinues\n\n- a\n- **b**\n1. x\n```\ncode\n```\n![sketch](annotation:ann_1)");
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
    const s = normalizeSource("Doc", [{ id: "keep", title: "a", body: "" }, { title: "b", body: "" }]);
    assert.equal(s.sections[0]!.id, "keep");
    assert.match(s.sections[1]!.id, /^sec_[0-9a-f]{10}$/);
    assert.throws(() => normalizeSource("Doc", [{ id: "x", title: "", body: "" }, { id: "x", title: "", body: "" }]), /duplicate/);
    assert.throws(() => normalizeSource("Doc", [{ id: "../x", title: "", body: "" }]), /must match/);
    assert.throws(() => normalizeSource("", [{ title: "", body: "" }]), /title/);
    assert.throws(() => normalizeSource("Doc", []), /non-empty/);
  });

  it("three-way merge: disjoint edits merge, overlapping edits conflict", () => {
    const base = doc([["a", "1"], ["b", "1"], ["c", "1"]]);
    const current = doc([["a", "2"], ["b", "1"], ["c", "1"]]);
    const ours = doc([["a", "1"], ["b", "3"], ["c", "1"], ["d", "new"]]);
    const m = merge3(base, current, ours);
    assert.ok(m.ok);
    assert.deepEqual(m.source.sections.map((s) => [s.id, s.body]), [["a", "2"], ["b", "3"], ["c", "1"], ["d", "new"]]);

    const clash = merge3(base, current, doc([["a", "9"], ["b", "1"], ["c", "1"]]));
    assert.deepEqual(clash, { ok: false, conflicts: [{ sectionId: "a", reason: "both_changed" }] });

    const delVsEdit = merge3(base, current, doc([["b", "1"], ["c", "1"]]));
    assert.deepEqual(delVsEdit, { ok: false, conflicts: [{ sectionId: "a", reason: "deleted_here_changed_there" }] });

    const cleanDelete = merge3(base, current, doc([["a", "1"], ["b", "1"]]));
    assert.ok(cleanDelete.ok);
    assert.deepEqual(cleanDelete.source.sections.map((s) => s.id), ["a", "b"]);
  });

  it("three-way merge keeps the other side's reorder when we did not reorder", () => {
    const base = doc([["a", "1"], ["b", "1"], ["c", "1"]]);
    const current = doc([["c", "1"], ["a", "1"], ["b", "1"]]);
    const ours = doc([["a", "1"], ["b", "2"], ["c", "1"]]);
    const m = merge3(base, current, ours);
    assert.ok(m.ok);
    assert.deepEqual(m.source.sections.map((s) => [s.id, s.body]), [["c", "1"], ["a", "1"], ["b", "2"]]);
  });

  it("wraps monospace text without exceeding the column budget", () => {
    const lines = wrap("aaaa bbbb cccc dddddddddddddddd", 8);
    assert.deepEqual(lines, ["aaaa", "bbbb", "cccc", "dddddddd", "dddddddd"]);
    assert.ok(lines.every((l) => l.length <= 8));
  });
});
