import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { Option } from "effect";
import { pngInfo } from "../src/render/png.ts";
import {
  figureTotalAtBottom,
  figureTotalAtTop,
  measureTotal,
  runLocusScenario,
  type ScenarioResult,
} from "./fixtures/locusScenario.ts";
import { deviceGet, startHarness, tool, type Harness } from "./helpers.ts";

/**
 * End-to-end with synthetic, text-free inputs: the agent's answer is an
 * editable vector figure, rendered by the real section renderer; the test reads
 * the pixels of the generated PNGs to check where the Total box is.
 */
describe("Locus wireframe → editable figure → arrow → Total moves up (no text anywhere)", () => {
  let h: Harness;
  let r: ScenarioResult;
  before(async () => {
    h = await startHarness();
    r = await runLocusScenario(h);
  });
  after(async () => {
    await h.close();
  });

  it("round 1 renders the figure with the solid Total box at the bottom of the phone frame", () => {
    const info = Option.getOrThrow(pngInfo(r.rev1Png));
    assert.equal(info.width, 1404);
    const m = measureTotal(r.rev1Png);
    assert.ok(m.frameBottom - m.frameTop > 800, `phone frame found (${JSON.stringify(m)})`);
    assert.ok(
      m.boxBottom - m.boxTop >= 110 && m.boxBottom - m.boxTop <= 130,
      `solid Total box found (${JSON.stringify(m)})`,
    );
    assert.ok(m.relative > 0.8, `Total is at the bottom (${m.relative.toFixed(2)})`);
  });

  it("round 2 renders the same figure with the Total box at the top", () => {
    const m = measureTotal(r.rev2Png);
    assert.ok(m.boxBottom - m.boxTop >= 110 && m.boxBottom - m.boxTop <= 130, JSON.stringify(m));
    assert.ok(m.relative < 0.3, `Total is at the top (${m.relative.toFixed(2)})`);
    const before = measureTotal(r.rev1Png);
    assert.equal(m.frameTop, before.frameTop, "same frame, only the box moved");
    assert.ok(before.boxTop - m.boxTop > 500, "moved up by the expected distance (580 figure px)");
  });

  it("the arrow note targeted the section with the figure exactly as the user saw it", () => {
    assert.equal(r.round2Target.sectionId, "screen");
    assert.equal(r.round2Target.revision, 1);
    assert.deepEqual(r.round2Target.sectionAtRevision.figure, figureTotalAtBottom);
  });

  it("history is intact: revision 1 still renders and reads as before", async () => {
    assert.ok(
      Buffer.from(r.rev1PngAfter).equals(Buffer.from(r.rev1Png)),
      "revision 1 PNG unchanged",
    );
    const v1 = await tool(h, "manual_list", { documentId: r.documentId, revision: 1 });
    assert.deepEqual(v1.data.source.sections[0].figure, figureTotalAtBottom);
    const v2 = await tool(h, "manual_list", { documentId: r.documentId });
    assert.deepEqual(v2.data.source.sections[0].figure, figureTotalAtTop);
    const detail = await deviceGet(h, `/v1/device/documents/${r.documentId}`);
    assert.deepEqual(
      detail.body.document.revisions.map(
        (x: { revision: number; note: string | null; resolves: string[] }) => [
          x.revision,
          x.note,
          x.resolves,
        ],
      ),
      [
        [1, null, [r.round1AnnotationId]],
        [2, "Move Total to the top", [r.round2AnnotationId]],
      ],
    );
    const view = await deviceGet(h, `/v1/device/documents/${r.documentId}/revisions/2`);
    assert.deepEqual(
      view.body.revision.sections[0].figure,
      figureTotalAtTop,
      "the device can read the figure source too",
    );
    assert.equal(view.body.revision.sections[0].annotations[0].status, "resolved");

    // The original sketch is still embedded in its own section.
    const sketch = await deviceGet(
      h,
      `/v1/device/documents/${r.documentId}/revisions/2/sections/sketch.png`,
    );

    assert.ok(Option.getOrThrow(pngInfo(sketch.body)).height > 936);
  });

  it("concurrent edits: figure changes merge per section and conflict on the same section", async () => {
    const base = (await tool(h, "manual_list", { documentId: r.documentId, revision: 2 })).data
      .source.sections;

    const tweak = { ...figureTotalAtTop, caption: "Total on top (bigger)" };

    const a = await tool(h, "manual_update", {
      documentId: r.documentId,
      baseRevision: 2,
      sections: base.map((s: { id: string }) => (s.id === "screen" ? { ...s, figure: tweak } : s)),
    });

    assert.equal(a.data.revision, 3);

    const b = await tool(h, "manual_update", {
      documentId: r.documentId,
      baseRevision: 2,
      sections: base.map((s: { id: string }) =>
        s.id === "sketch" ? { ...s, body: "Sketch kept for reference." } : s,
      ),
    });

    assert.equal(b.data.merged, true);

    const merged = (await tool(h, "manual_list", { documentId: r.documentId })).data.source
      .sections;

    assert.equal(merged[0].figure.caption, "Total on top (bigger)");
    assert.equal(merged[1].body, "Sketch kept for reference.");

    const c = await tool(h, "manual_update", {
      documentId: r.documentId,
      baseRevision: 2,
      sections: base.map((s: { id: string }) =>
        s.id === "screen" ? { ...s, figure: { ...figureTotalAtTop, caption: "Other" } } : s,
      ),
    });

    assert.equal(c.data.status, "conflict");
    assert.deepEqual(c.data.conflicts, [{ sectionId: "screen", reason: "both_changed" }]);
  });
});
