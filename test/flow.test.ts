import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Effect, Option, Predicate, Schema } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { pngInfo } from "../src/render/png.ts";
import { locusWireframePng, moveTotalUpArrowPng } from "./fixtures/synth.ts";
import { modernPost } from "./fixtures/modern.ts";
import { deviceGet, mcp, sendPrompt, startHarness, tool, type Harness } from "./helpers.ts";

/**
 * Two full rounds with synthetic data:
 *  1. a blank NOTE page with a hand-drawn "Locus" wireframe starts a new session;
 *     the agent reads the drawing over MCP and publishes a document;
 *  2. a lasso arrow on the "Total" section ("move total to the top") joins the same
 *     session; the agent updates the document and resolves the note.
 */
describe("Locus wireframe: two rounds", () => {
  let h: Harness;
  const wireframe = locusWireframePng();
  const arrow = moveTotalUpArrowPng();
  let sessionId = "";
  let documentId = "";
  let promptId = "";

  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h.close();
  });

  it("produces real PNG fixtures", () => {
    assert.deepEqual(pngInfo(wireframe), Option.some({ width: 702, height: 936 }));
    assert.deepEqual(pngInfo(arrow), Option.some({ width: 400, height: 520 }));
  });

  it("lists only allowlisted project keys and labels (no paths)", async () => {
    const r = await deviceGet(h, "/v1/device/projects");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.projects, [
      { key: "locus", label: "Locus" },
      { key: "atlas", label: "Atlas" },
    ]);
  });

  it("round 1: blank page drawing starts a new thread in the allowlisted project", async () => {
    const meta = {
      clientId: "nomad-0001-wireframe",
      kind: "page",
      createdAt: "2026-12-15T09:00:00Z",
      target: { pageKey: "pk_locus_note_p1", projectKey: "locus" },
      page: { fileKind: "NOTE", page: 0, width: 1404, height: 1872 },
      text: "Locus expenses screen",
    };

    const r = await sendPrompt(h, meta, wireframe, {
      page: wireframe,
      ink: {
        strokes: [
          [
            [1, 2],
            [3, 4],
          ],
        ],
      },
    });

    assert.equal(r.status, 202);
    assert.equal(r.body.replayed, false);
    assert.equal(r.body.prompt.status, "queued");
    sessionId = r.body.prompt.sessionId;
    promptId = r.body.prompt.id;

    // Offline retry of the same gesture is idempotent.
    const again = await sendPrompt(h, meta, wireframe, {
      page: wireframe,
      ink: {
        strokes: [
          [
            [1, 2],
            [3, 4],
          ],
        ],
      },
    });

    assert.equal(again.status, 200);
    assert.equal(again.body.replayed, true);
    assert.equal(again.body.prompt.id, promptId);

    // It waits, unread, until an agent asks for it.
    const p = await deviceGet(h, `/v1/device/prompts/${promptId}`);
    assert.equal(p.body.prompt.status, "queued");
    assert.equal(p.body.prompt.reason, null);
    const s = await deviceGet(h, `/v1/device/sessions/${sessionId}`);
    assert.equal(s.body.session.title, `Nomad: Locus [${sessionId}]`);
    assert.equal(s.body.session.projectKey, "locus");
  });

  it("round 1: the agent sees the real image over MCP and publishes a document", async () => {
    const init = await mcp(h, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    });

    assert.equal(init.body.result.protocolVersion, "2025-06-18");
    assert.equal((await mcp(h, "notifications/initialized")).status, 202);
    const list = await mcp(h, "tools/list");
    assert.deepEqual(
      list.body.result.tools.map((t: { name: string }) => t.name),
      [
        "manual_annotations",
        "manual_read_pages",
        "manual_publish",
        "manual_update",
        "manual_list",
        "manual_upload_pdf",
        "manual_export",
        "manual_backup",
        "manual_restore",
        "manual_setup",
      ],
    );

    const { result, data } = await tool(h, "manual_annotations", {
      sessionId,
      includePageImages: true,
    });

    assert.equal(data.annotations.length, 1);
    const ann = data.annotations[0];
    assert.equal(ann.id, promptId);
    assert.equal(ann.text, "Locus expenses screen");
    assert.deepEqual(ann.page, { fileKind: "NOTE", page: 0, width: 1404, height: 1872 });
    assert.deepEqual(ann.ink, {
      strokes: [
        [
          [1, 2],
          [3, 4],
        ],
      ],
    });
    const images = result.content.filter((c: { type: string }) => c.type === "image");
    assert.equal(images.length, 2, "lasso image + page context");
    // A note's image is sent as the tablet captured it: only review pages get the ink drawn.
    assert.ok(Buffer.from(images[0].data, "base64").equals(wireframe), "image bytes round-trip");
    assert.ok(Buffer.from(images[1].data, "base64").equals(wireframe), "context round-trips");

    // Reading pending again returns nothing: they were marked seen.
    const again = await tool(h, "manual_annotations", { sessionId });
    assert.equal(again.data.annotations.length, 0);

    const pub = await tool(h, "manual_publish", {
      sessionId,
      title: "Locus — expenses screen",
      resolves: [promptId],
      sections: [
        { id: "header", title: "Header", body: "# Locus\nApp bar with the month selector." },
        {
          id: "expenses",
          title: "Expense list",
          body:
            "- Coffee 3.20\n- Train 12.00\n- Lunch 9.50\n\n![Original sketch](annotation:" +
            promptId +
            ")",
        },
        { id: "total", title: "Total", body: "Sticky footer showing **Total 24.70**." },
      ],
    });

    assert.equal(pub.data.revision, 1);
    documentId = pub.data.documentId;
    assert.deepEqual(
      pub.data.sections.map((s: { id: string }) => s.id),
      ["header", "expenses", "total"],
    );
  });

  it("round 1: the Nomad can list, view and render the published document", async () => {
    const docs = await deviceGet(h, `/v1/device/documents?sessionId=${sessionId}`);
    assert.equal(docs.body.documents.length, 1);
    const view = await deviceGet(h, `/v1/device/documents/${documentId}/revisions/latest`);
    assert.equal(view.status, 200);
    assert.equal(view.body.revision.revision, 1);
    const total = view.body.revision.sections.find((s: { id: string }) => s.id === "total");
    const png = await deviceGet(h, total.png);
    assert.equal(png.status, 200);
    assert.equal(png.headers.get("content-type"), "image/png");
    const info = Option.getOrThrow(pngInfo(png.body));
    assert.ok(info.width === 1404 && info.height > 200, "section rendered as a Nomad-width PNG");
    // The section with the embedded sketch is taller than the sketch itself.
    const expenses = view.body.revision.sections.find((s: { id: string }) => s.id === "expenses");
    const tall = Option.getOrThrow(pngInfo((await deviceGet(h, expenses.png)).body));
    assert.ok(tall.height > 936);
    const p = await deviceGet(h, `/v1/device/prompts/${promptId}`);
    assert.equal(p.body.prompt.status, "resolved");
    assert.equal(p.body.prompt.resolvedRevision, 1);
  });

  it("round 2: a lasso arrow on the Total section resumes the same thread", async () => {
    const r = await sendPrompt(
      h,
      {
        clientId: "nomad-0002-arrow",
        kind: "lasso",
        target: { pageKey: "pk_locus_doc_total", documentId, revision: 1, sectionId: "total" },
        page: { fileKind: "NOTE", page: 3, width: 1404, height: 1872 },
        rect: { x: 100, y: 1200, width: 400, height: 520 },
      },
      arrow,
    );

    assert.equal(r.status, 202);
    assert.equal(r.body.prompt.sessionId, sessionId, "routed to the document's session");
    const id2 = r.body.prompt.id;

    const { result, data } = await tool(h, "manual_annotations", { sessionId });
    assert.equal(data.annotations.length, 1);
    const ann = data.annotations[0];
    assert.equal(ann.id, id2);
    assert.equal(ann.target.sectionId, "total");
    assert.equal(ann.target.stale, false);
    assert.equal(ann.target.sectionAtRevision.title, "Total");
    assert.deepEqual(ann.rect, { x: 100, y: 1200, width: 400, height: 520 });
    const img = result.content.find((c: { type: string }) => c.type === "image");
    assert.ok(Buffer.from(img.data, "base64").equals(arrow));

    const src = await tool(h, "manual_list", { documentId });
    const sections = src.data.source.sections;
    const moved = [sections[2], sections[0], sections[1]];
    moved[0] = { ...moved[0], body: "Total 24.70, pinned at the top above the list." };

    const upd = await tool(h, "manual_update", {
      documentId,
      baseRevision: 1,
      sections: moved,
      resolves: [id2],
      note: "Move Total to the top",
    });

    assert.equal(upd.data.status, "updated");
    assert.equal(upd.data.revision, 2);
    assert.deepEqual(
      upd.data.sections.map((s: { id: string }) => s.id),
      ["total", "header", "expenses"],
    );

    const view = await deviceGet(h, `/v1/device/documents/${documentId}/revisions/2`);
    assert.equal(view.body.revision.sections[0].id, "total");
    assert.equal(view.body.revision.sections[0].annotations[0].status, "resolved");
    // History: revision 1 is still available unchanged.
    const old = await deviceGet(h, `/v1/device/documents/${documentId}/revisions/1`);
    assert.equal(old.body.revision.sections[2].id, "total");
    const detail = await deviceGet(h, `/v1/device/documents/${documentId}`);
    assert.deepEqual(
      detail.body.document.revisions.map((r: { revision: number; note: string | null }) => [
        r.revision,
        r.note,
      ]),
      [
        [1, null],
        [2, "Move Total to the top"],
      ],
    );
  });

  it("round 2: a note on the old revision stays answerable and is flagged stale with the original section", async () => {
    const r = await sendPrompt(
      h,
      {
        clientId: "nomad-0003-late-note",
        kind: "lasso",
        target: { pageKey: "pk_locus_doc_total", documentId, revision: 1, sectionId: "total" },
        page: { fileKind: "NOTE", page: 3 },
        text: "bold",
      },
      arrow,
    );

    assert.equal(r.status, 202);
    const { data } = await tool(h, "manual_annotations", { documentId });
    const ann = data.annotations[0];
    assert.equal(ann.target.stale, true);
    assert.equal(ann.target.currentRevision, 2);
    assert.equal(ann.target.sectionAtRevision.body, "Sticky footer showing **Total 24.70**.");
  });

  it("conflicting concurrent edits are rejected, disjoint ones merge", async () => {
    const base = (await tool(h, "manual_list", { documentId, revision: 1 })).data.source.sections;

    const conflicting = base.map((s: { id: string; body: string }) =>
      s.id === "total" ? { ...s, body: "Different total" } : s,
    );

    const c = await tool(h, "manual_update", {
      documentId,
      baseRevision: 1,
      sections: conflicting,
    });

    assert.equal(c.result.isError, true);
    assert.equal(c.data.status, "conflict");
    assert.deepEqual(c.data.conflicts, [{ sectionId: "total", reason: "both_changed" }]);
    assert.equal(
      (await tool(h, "manual_list", { documentId })).data.latestRevision,
      2,
      "nothing written",
    );

    const disjoint = base.map((s: { id: string; body: string }) =>
      s.id === "header" ? { ...s, body: "# Locus\nMonth selector + search." } : s,
    );

    const m = await tool(h, "manual_update", { documentId, baseRevision: 1, sections: disjoint });
    assert.equal(m.data.status, "updated");
    assert.equal(m.data.merged, true);
    assert.equal(m.data.revision, 3);
    const latest = (await tool(h, "manual_list", { documentId })).data.source.sections;
    assert.deepEqual(
      latest.map((s: { id: string }) => s.id),
      ["total", "header", "expenses"],
      "keeps the move from rev 2",
    );
    assert.equal(
      latest.find((s: { id: string }) => s.id === "header").body,
      "# Locus\nMonth selector + search.",
    );
    assert.equal(
      latest.find((s: { id: string }) => s.id === "total").body,
      "Total 24.70, pinned at the top above the list.",
    );
  });
});

const Inks = Schema.Struct({
  annotations: Schema.Array(Schema.Struct({ id: Schema.String, ink: Schema.Unknown })),
});

/** Stored ink as JSON, if it is. */
const storedJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json));

const ToolText = Schema.Struct({
  content: Schema.NonEmptyArray(Schema.Struct({ type: Schema.String, text: Schema.String })),
});

/** Three characters past U+FFFF, two UTF-16 units each, with UTF-8 lead bytes F0, F1 and F4. */
const ASTRAL = "\u{1F600}\u{40000}\u{10FFFF}";

/** Ink JSON `units` UTF-16 units long, `astral` times ASTRAL in it. */
const inkText = (units: number, astral: number) => {
  const head = `{"t":"${Str.repeat(astral)(ASTRAL)}`;

  return `${head}${Str.repeat(units - head.length - 2)("a")}"}`;
};

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

/** Ink longer than 20,000 UTF-16 units, as 1aea2e7 answered it: their number. */
const omitted = (text: string) => ({ omitted: true, bytes: text.length });

/** What 1aea2e7 answered for a note's ink: up to 20,000 UTF-16 units as is, else their number. */
const answeredBefore = (text: string) =>
  text.length <= 20_000 ? decodeJson(text) : Effect.succeed(omitted(text));

describe("ink in an agent's view of a note", () => {
  let h: Harness;

  before(() =>
    startHarness().then((started) => {
      h = started;
    }),
  );
  after(() => h.close());

  it("answers ink exactly as before, characters past U+FFFF around the limit included", () =>
    Effect.gen(function* () {
      const inks = [
        inkText(20_000, 100),
        inkText(19_999, 100),
        inkText(20_001, 100),
        // Under the limit in characters (20,000), over it in UTF-16 units (30,000).
        inkText(30_000, 3334),
        // Over it in both: only its length is read.
        inkText(40_000, 1000),
        '{"strokes":[[[1,2]]]}',
      ];

      assert.deepEqual(
        Arr.map(inks, (text) => text.length),
        [20_000, 19_999, 20_001, 30_000, 40_000, 21],
      );
      assert.equal(Arr.fromIterable(inkText(30_000, 3334)).length, 19_998, "characters");

      const sent = yield* Effect.forEach(
        inks,
        (text, index) =>
          Effect.flatMap(decodeJson(text), (ink) =>
            Effect.promise(() =>
              sendPrompt(
                h,
                {
                  clientId: `ink-case-${index}`,
                  kind: "page",
                  target: { pageKey: `pk_ink_${index}`, projectKey: "locus" },
                  page: { fileKind: "NOTE", page: 0 },
                },
                locusWireframePng(),
                { ink },
              ),
            ),
          ),
        { concurrency: 1 },
      );

      assert.deepEqual(
        Arr.map(sent, ({ body, status }) => [status, body.error?.code]),
        Arr.map(inks, () => [202, undefined]),
      );

      const expected = yield* Effect.forEach(inks, answeredBefore, { concurrency: 1 });

      // The store gives the ink it shows as its text, and the length of the rest.
      const stored = h.app.store.agentAnnotations({
        status: "all",
        limit: 50,
        fitting: (rows) => rows.length,
      });

      // SQLite gives the ink only within 20,000 UTF-16 units, else their number alone.
      assert.deepEqual(
        Arr.map(stored.rows, ({ ink }) => (Predicate.isNumber(ink) ? ink : "the ink")),
        ["the ink", "the ink", 20_001, 30_000, 40_000, "the ink"],
      );
      assert.deepEqual(
        Arr.map(stored.annotations, ({ ink }) => ink),
        Arr.map(inks, (text) => (text.length <= 20_000 ? text : omitted(text))),
      );

      const args = { status: "all", includeImages: false };

      const legacy = yield* Effect.promise(() => tool(h, "manual_annotations", args));

      const modern = yield* Effect.flatMap(
        modernPost(
          h.url,
          h.agentToken,
        )({ method: "tools/call", params: { name: "manual_annotations", arguments: args } }),
        ({ answer }) =>
          Effect.flatMap(
            Schema.decodeUnknownEffect(ToolText)(Option.getOrNull(answer)?.result),
            ({ content }) => Schema.decodeEffect(Schema.fromJsonString(Inks))(content[0].text),
          ),
      );

      for (const data of [legacy.data, modern]) {
        const { annotations } = yield* Schema.decodeUnknownEffect(Inks)(data);

        assert.deepEqual(
          Arr.map(annotations, ({ ink }) => ink),
          expected,
        );
      }
    }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise));

  it("counts stored ink with a NUL in it as fc13716 did, around the limit and past U+FFFF", () =>
    Effect.gen(function* () {
      // Damaged ink: SQLite's own length stops at the NUL, JavaScript's does not.
      const inks = [
        `{\u0000${Str.repeat(19_997)("x")}`,
        `{\u0000${Str.repeat(19_998)("x")}`,
        `{\u0000${Str.repeat(19_999)("x")}`,
        `{\u0000${Str.repeat(20_001)("x")}`,
        // Under the limit in characters (15,002), over it in UTF-16 units (25,002).
        `{\u0000${Str.repeat(5_000)(ASTRAL)}${Str.repeat(10_000)("x")}`,
        "\u0000",
      ];

      assert.deepEqual(
        Arr.map(inks, (text) => text.length),
        [19_999, 20_000, 20_001, 20_003, 40_002, 1],
      );

      const clientIds = Arr.map(inks, (_, index) => `ink-nul-${index}`);

      yield* Effect.forEach(
        clientIds,
        (clientId, index) =>
          Effect.promise(() =>
            sendPrompt(
              h,
              {
                clientId,
                kind: "page",
                target: { pageKey: `pk_nul_${index}`, projectKey: "locus" },
                page: { fileKind: "NOTE", page: 0 },
              },
              locusWireframePng(),
              { ink: { strokes: [] } },
            ),
          ),
        { concurrency: 1 },
      );

      Arr.forEach(Arr.zip(clientIds, inks), ([clientId, text]) => {
        h.app.db.sql.exec("UPDATE prompts SET ink_json = ? WHERE client_id = ?", text, clientId);
      });

      const ids = Arr.flatMap(clientIds, (clientId) =>
        Arr.map(
          h.app.db.sql
            .exec<{ readonly id: string }>("SELECT id FROM prompts WHERE client_id = ?", clientId)
            .toArray(),
          ({ id }) => id,
        ),
      );

      assert.equal(ids.length, inks.length);

      const ours = <A extends { readonly id: string }>(rows: ReadonlyArray<A>) =>
        Arr.map(ids, (id) => Arr.findFirst(rows, (row) => row.id === id));

      // fc13716 read the ink out and answered by its length in UTF-16 units.
      const expected = Arr.map(inks, (text) =>
        Option.some(
          text.length > 20_000
            ? { omitted: true, bytes: text.length }
            : Option.getOrElse(storedJson(text), () => ({ unreadable: true, bytes: text.length })),
        ),
      );

      const stored = h.app.store.agentAnnotations({
        status: "all",
        limit: 50,
        fitting: (rows) => rows.length,
      });

      assert.deepEqual(
        Arr.map(
          ours(stored.rows),
          Option.map(({ ink }) => ink),
        ),
        Arr.map(inks, (text) => Option.some(text.length > 20_000 ? text.length : text)),
        "the store reads out only ink within the limit",
      );

      const args = { status: "all", includeImages: false };

      const legacy = yield* Effect.promise(() => tool(h, "manual_annotations", args));

      const modern = yield* Effect.flatMap(
        modernPost(
          h.url,
          h.agentToken,
        )({ method: "tools/call", params: { name: "manual_annotations", arguments: args } }),
        ({ answer }) =>
          Effect.flatMap(
            Schema.decodeUnknownEffect(ToolText)(Option.getOrNull(answer)?.result),
            ({ content }) => Schema.decodeEffect(Schema.fromJsonString(Inks))(content[0].text),
          ),
      );

      for (const data of [legacy.data, modern]) {
        const { annotations } = yield* Schema.decodeUnknownEffect(Inks)(data);

        assert.deepEqual(
          Arr.map(
            ours(annotations),
            Option.map(({ ink }) => ink),
          ),
          expected,
        );
      }
    }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise));
});
