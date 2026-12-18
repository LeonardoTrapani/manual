import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import type { Section } from "../src/core/document.ts";
import { Database } from "../src/core/sql.ts";
import { jsonText } from "../src/core/json.ts";
import { layoutSection } from "../src/render/render.ts";
import { pngOfSize } from "./fixtures/memory.ts";
import { bearer, bodyOf, credentials, inWorker, rpc, send, upload } from "./fixtures/worker.ts";

/**
 * A restore checks each revision with normalizeSource but stores the JSON it was given, so a section
 * may come back with `"figure": null`. It is a section without a figure: it renders, and the agent
 * sees it as the user did, without a figure key.
 */

const RESTORED: Section = { id: "one", title: "One", body: "Text." };

// What a restored revision may hold: `Section` has no room for a null figure, the JSON does.
const restored: Section = Object.assign({}, RESTORED, { figure: null });

/** The height `section` lays out at in `typeface`. */
const heightOf = (section: Section, typeface: "mono" | "serif") =>
  layoutSection(
    {
      docTitle: "Plan",
      documentId: "doc_restored",
      revision: 1,
      typeface,
      section,
      annotationImage: () => null,
    },
    "monospace",
  ).height;

const Published = Schema.Struct({
  result: Schema.Struct({ structuredContent: Schema.Struct({ documentId: Schema.String }) }),
});

const Annotations = Schema.Struct({
  result: Schema.Struct({
    structuredContent: Schema.Struct({
      annotations: Schema.Array(
        Schema.Struct({
          target: Schema.NullOr(Schema.Struct({ sectionAtRevision: Schema.Unknown })),
        }),
      ),
    }),
  }),
});

describe("a section restored with a null figure", () => {
  it("lays out in both typefaces as a section without a figure", () => {
    assert.equal(heightOf(restored, "mono"), heightOf(RESTORED, "mono"));
    assert.equal(heightOf(restored, "serif"), heightOf(RESTORED, "serif"));
  });

  it("renders as a PNG and shows the agent the section without a figure", () =>
    inWorker(
      Effect.gen(function* () {
        const tokens = yield* credentials;
        const sent = yield* upload(tokens.device, "restored-0001", pngOfSize(64));

        const { prompt } = yield* bodyOf(
          sent,
          Schema.Struct({ prompt: Schema.Struct({ id: Schema.String, sessionId: Schema.String }) }),
        );

        // The Worker fixture's rasterizer expects the drawing of a note in every section.
        const body = `![note](annotation:${prompt.id})`;

        const published = yield* rpc(tokens.agent, "manual_publish", {
          sessionId: prompt.sessionId,
          title: "Plan",
          sections: [{ id: RESTORED.id, title: RESTORED.title, body }],
        });

        const { documentId } = (yield* bodyOf(published, Published)).result.structuredContent;
        const db = yield* Database;

        // What a restore of a backup carrying `"figure": null` leaves in the store.
        db.sql.exec(
          `UPDATE revisions SET source_json = json_set(source_json, '$.sections[0].figure', json('null'))
            WHERE document_id = ?`,
          documentId,
        );
        db.sql.exec("DELETE FROM renders WHERE document_id = ?", documentId);

        const png = yield* send(
          `/v1/device/documents/${documentId}/revisions/1/sections/${RESTORED.id}.png`,
          { headers: bearer(tokens.device) },
        );

        assert.equal(png.status, 200);

        const form = new FormData();

        const meta = yield* jsonText({
          clientId: "restored-0002",
          kind: "page",
          target: { pageKey: "pk_restored", documentId, revision: 1, sectionId: RESTORED.id },
          page: { fileKind: "NOTE", page: 0 },
        });

        form.set("meta", meta);
        form.set("image", new Blob([pngOfSize(64)], { type: "image/png" }), "lasso.png");

        const note = yield* send("/v1/device/prompts", {
          method: "POST",
          headers: bearer(tokens.device),
          body: form,
        });

        assert.equal(note.status, 202);

        const read = yield* rpc(tokens.agent, "manual_annotations", {
          sessionId: prompt.sessionId,
          status: "all",
        });

        const { annotations } = (yield* bodyOf(read, Annotations)).result.structuredContent;

        // The first upload was a page of its own, not a note on the document.
        const onSection = Arr.filterMap(annotations, ({ target }) =>
          target === null ? Result.failVoid : Result.succeed(target.sectionAtRevision),
        );

        assert.deepEqual(onSection, [{ title: RESTORED.title, body }]);
      }),
    ));
});
