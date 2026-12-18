import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Effect, Exit, Schema, Scope } from "effect";
import * as Arr from "effect/Array";
import { decodePng } from "manual/test/fixtures/pngDecode.ts";
import { locusWireframePng, moveTotalUpArrowPng } from "manual/test/fixtures/synth.ts";
import { assertGlyphsDrawn, GLYPH_SECTION } from "manual/test/fixtures/textInk.ts";

import {
  call,
  decoded,
  deviceGet,
  mcpClient,
  pageNote,
  provisioned,
  sendNote,
  type Provisioned,
} from "./fixtures/clients.ts";
import { run, runningStack, stateDirectory } from "./fixtures/stack.ts";

/**
 * Manual Cloud end to end on workerd: the bundle and the bindings alchemy.run.ts deploys, real
 * Durable Object SQLite, real (local) R2, the WebAssembly renderer. Synthetic data, loopback only.
 */

const Prompt = Schema.Struct({
  prompt: Schema.Struct({ id: Schema.String, status: Schema.String, sessionId: Schema.String }),
});

const Sent = Schema.Struct({ ...Prompt.fields, replayed: Schema.Boolean });

const Notes = Schema.Struct({
  annotations: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })),
  remaining: Schema.Finite,
});

const Published = Schema.Struct({ documentId: Schema.String, revision: Schema.Finite });

const Conflict = Schema.Struct({ status: Schema.Literal("conflict") });

const Document = Schema.Struct({
  document: Schema.Struct({
    latestRevision: Schema.Finite,
    revisions: Schema.Array(Schema.Struct({ revision: Schema.Finite })),
  }),
});

const Session = Schema.Struct({
  session: Schema.Struct({
    prompts: Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String })),
  }),
});

const notesOf = (notes: typeof Notes.Type) => Arr.map(notes.annotations, (note) => note.id);

const sectionPath = (documentId: string, revision: number, section: string) =>
  `/documents/${documentId}/revisions/${revision}/sections/${section}.png`;

const bytesOf = (png: Uint8Array) => Buffer.from(png);

/** A page note, its answer, a lasso note on the answer, the revision: what the product is for. */
const rounds = (url: string, space: Provisioned) =>
  Effect.gen(function* () {
    const { agent, device } = space;
    const client = yield* mcpClient(url, agent);
    const page = bytesOf(locusWireframePng());
    const sent = yield* sendNote(url, device, { meta: pageNote("page-0001"), image: page });
    const { prompt: first } = yield* decoded(sent, Sent);

    assert.deepEqual([sent.status, first.status], [202, "queued"]);

    const { sessionId } = first;
    const read = yield* call(client, "manual_annotations", { sessionId }, Notes);

    assert.deepEqual(notesOf(read.data), [first.id]);
    assert.deepEqual(read.images, [page], "the agent gets the page as it was written");

    const published = yield* call(
      client,
      "manual_publish",
      {
        sessionId,
        title: "Spese di più città",
        sections: [
          {
            id: "note",
            title: "Nota",
            body: `Il totale è giù:\n\n![nota](annotation:${first.id})`,
          },
          GLYPH_SECTION,
        ],
        resolves: [first.id],
      },
      Published,
    );

    const { documentId } = published.data;

    assert.equal(published.data.revision, 1);

    const lasso = bytesOf(moveTotalUpArrowPng());

    const onDocument = yield* sendNote(url, device, {
      meta: {
        clientId: "lasso-0001",
        kind: "lasso",
        target: { pageKey: "pk_document", documentId, revision: 1, sectionId: "note" },
        page: { fileKind: "NOTE", page: 1, width: 1404, height: 1872 },
        rect: { x: 100, y: 200, width: 400, height: 300 },
      },
      image: lasso,
      page,
    });

    const { prompt: second } = yield* decoded(onDocument, Sent);

    assert.equal(second.sessionId, sessionId, "the lasso joins the document's session");

    const marks = yield* call(
      client,
      "manual_annotations",
      { sessionId, includePageImages: true },
      Notes,
    );

    assert.deepEqual(marks.data.annotations, [{ id: second.id, kind: "lasso" }]);
    assert.deepEqual(
      Arr.map(marks.images, (image) => image.equals(lasso) || image.equals(page)),
      [true, true],
    );

    const revise = (baseRevision: number, body: string) => ({
      documentId,
      baseRevision,
      sections: [{ id: "note", title: "Nota", body }, GLYPH_SECTION],
      resolves: [second.id],
    });

    const updated = yield* call(
      client,
      "manual_update",
      revise(1, `**Totale in alto**\n\n![segno](annotation:${second.id})`),
      Published,
    );

    assert.equal(updated.data.revision, 2);
    yield* call(client, "manual_update", revise(1, "Vecchio"), Conflict);

    return { documentId, sessionId, prompt: second.id };
  });

describe("Manual Cloud on workerd", () => {
  it("serves a tablet and an MCP agent end to end, and keeps everything across a restart", () =>
    run(
      Effect.gen(function* () {
        const directory = yield* stateDirectory;

        const firstRun = yield* Effect.acquireRelease(Scope.make(), (scope) =>
          Scope.close(scope, Exit.void),
        );

        const url = yield* Scope.provide(runningStack(directory), firstRun);
        const space = yield* provisioned(url, "Uno");
        const { device } = space;
        const made = yield* Effect.scoped(rounds(url, space));

        const { document } = yield* Effect.flatMap(
          deviceGet(url, device, `/documents/${made.documentId}`),
          (answer) => decoded(answer, Document),
        );

        assert.equal(document.latestRevision, 2);
        assert.deepEqual(
          Arr.map(document.revisions, (revision) => revision.revision),
          [1, 2],
        );

        const png = (revision: number, section: string) =>
          deviceGet(url, device, sectionPath(made.documentId, revision, section));

        const before = yield* png(1, "note");
        const after = yield* png(2, "note");
        const glyphs = yield* png(1, GLYPH_SECTION.id);

        assert.deepEqual([before.status, after.status, glyphs.status], [200, 200, 200]);
        assert.equal(decodePng(before.bytes).width, 1404);
        assert.notDeepEqual(before.bytes, after.bytes, "each revision has its own drawing");
        assertGlyphsDrawn(glyphs.bytes, {
          docTitle: "Spese di più città",
          documentId: made.documentId,
          revision: 1,
        });

        const waiting = yield* sendNote(url, device, {
          meta: pageNote("waiting-0001"),
          image: locusWireframePng(),
        });

        const { prompt } = yield* decoded(waiting, Sent);

        yield* Scope.close(firstRun, Exit.void);

        const again = yield* runningStack(directory);
        const session = yield* deviceGet(again, device, `/sessions/${prompt.sessionId}`);

        const { prompts } = (yield* decoded(session, Session)).session;

        // Still unread after the restart: it waits for an agent to read it.
        assert.deepEqual(
          Arr.filter(prompts, ({ id }) => id === prompt.id),
          [{ id: prompt.id, status: "queued" }],
        );

        const replay = yield* sendNote(again, device, {
          meta: pageNote("waiting-0001"),
          image: locusWireframePng(),
        });

        assert.equal(replay.status, 200);
        assert.equal((yield* decoded(replay, Sent)).prompt.id, prompt.id);

        const cached = yield* deviceGet(again, device, sectionPath(made.documentId, 2, "note"));

        assert.ok(bytesOf(cached.bytes).equals(after.bytes), "the drawing comes from the cache");
      }),
    ));
});
