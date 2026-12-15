import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Option, Result, Schema } from "effect";
import * as Arr from "effect/Array";
import { Base64 } from "effect/encoding";
import { locusWireframePng, moveTotalUpArrowPng } from "./fixtures/synth.ts";
import { PROJECTS, sendPrompt, startHarness, type Harness } from "./helpers.ts";

/**
 * A second MCP client, unrelated to T3: the official SDK client over Streamable HTTP. It reads
 * notes with their images, publishes and revises a document over several rounds, with no agent
 * host at all and with a T3-configured service whose project only MCP clients poll.
 */

const Text = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });

const Image = Schema.Struct({
  type: Schema.Literal("image"),
  data: Schema.String,
  mimeType: Schema.String,
});

const ToolOutput = Schema.Struct({
  content: Schema.Array(Schema.Union([Text, Image])),
  isError: Schema.optional(Schema.Boolean),
});

const Annotations = Schema.Struct({
  annotations: Schema.Array(Schema.Struct({ id: Schema.String })),
});

const Published = Schema.Struct({
  documentId: Schema.String,
  revision: Schema.Finite,
});

const Conflict = Schema.Struct({
  status: Schema.Literal("conflict"),
  currentRevision: Schema.Finite,
});

const Listed = Schema.Struct({
  host: Schema.String,
  sessions: Schema.Array(Schema.Struct({ sessionId: Schema.String })),
});

const Prompt = Schema.Struct({
  status: Schema.Finite,
  body: Schema.Struct({ prompt: Schema.Struct({ id: Schema.String, sessionId: Schema.String }) }),
});

/** JSON arguments of a tool call or a device upload. */
type ToolArgs = Readonly<Record<string, Schema.Json>>;

const ErrorBody = Schema.Struct({ error: Schema.String });

const harness = (options: Parameters<typeof startHarness>[0]) =>
  Effect.acquireRelease(
    Effect.promise(() => startHarness(options)),
    (h) => Effect.promise(() => h.close()),
  );

/** The SDK client, connected with an agent token, closed with the scope. */
const sdkClient = (h: Harness) =>
  Effect.acquireRelease(
    Effect.promise(() => {
      const client = new Client({ name: "generic-mcp-client", version: "1.0.0" });

      const transport = new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${h.agentToken}` } },
      });

      return client.connect(transport).then(() => client);
    }),
    (client) => Effect.promise(() => client.close()),
  );

/** Calls a tool; the decoded content, and the JSON of its first text block decoded with `schema`. */
const call = <S extends Schema.Top & Schema.Decoder<unknown>>(
  client: Client,
  name: string,
  args: ToolArgs,
  schema: S,
) =>
  Effect.gen(function* () {
    const raw = yield* Effect.promise(() => client.callTool({ name, arguments: args }));
    const output = yield* Schema.decodeUnknownEffect(ToolOutput)(raw);
    const first = Arr.findFirst(output.content, (item) => item.type === "text");
    const text = Option.getOrThrow(Option.filter(first, Schema.is(Text)));
    const data = yield* Schema.decodeEffect(Schema.fromJsonString(schema))(text.text);

    return { output, data };
  });

const imagesOf = (output: typeof ToolOutput.Type) => Arr.filter(output.content, Schema.is(Image));

const prompt = (h: Harness, meta: ToolArgs, image: Uint8Array) =>
  Effect.flatMap(
    Effect.promise(() => sendPrompt(h, meta, image)),
    Schema.decodeUnknownEffect(Prompt),
  );

const pageNote = (clientId: string, projectKey: string) => ({
  clientId,
  kind: "page",
  target: { pageKey: `pk_${clientId}`, projectKey },
  page: { fileKind: "NOTE", page: 0 },
});

const sections = (total: string) => [
  { id: "list", title: "Expenses", body: "- Coffee 3.20\n- Train 12.00" },
  { id: "total", title: "Total", body: total },
];

/** Note → read with image → publish → note on the document → revise → stale revise refused. */
const rounds = (h: Harness, client: Client, projectKey: string) =>
  Effect.gen(function* () {
    const wireframe = locusWireframePng();
    const first = yield* prompt(h, pageNote("generic-0001", projectKey), wireframe);
    const sessionId = first.body.prompt.sessionId;

    assert.equal(first.status, 202);
    yield* Effect.promise(() => h.app.dispatcher.runOnce());

    const listed = yield* call(client, "manual_list", {}, Listed);

    assert.ok(Arr.some(listed.data.sessions, (session) => session.sessionId === sessionId));

    const read = yield* call(client, "manual_annotations", { sessionId }, Annotations);
    const [image] = imagesOf(read.output);

    assert.deepEqual(
      Arr.map(read.data.annotations, (note) => note.id),
      [first.body.prompt.id],
    );
    assert.equal(image?.mimeType, "image/png");
    assert.deepEqual(
      Result.getOrThrow(Base64.decode(image?.data ?? "")),
      new Uint8Array(wireframe),
    );

    const published = yield* call(
      client,
      "manual_publish",
      {
        sessionId,
        title: "Expenses",
        sections: sections("Total 15.20"),
        resolves: [first.body.prompt.id],
      },
      Published,
    );

    assert.equal(published.data.revision, 1);

    const documentId = published.data.documentId;

    const second = yield* prompt(
      h,
      {
        clientId: "generic-0002",
        kind: "lasso",
        target: { pageKey: "pk_generic_doc", documentId, revision: 1, sectionId: "total" },
        page: { fileKind: "NOTE", page: 1 },
      },
      moveTotalUpArrowPng(),
    );

    assert.equal(second.body.prompt.sessionId, sessionId, "the note joins the document's session");
    yield* Effect.promise(() => h.app.dispatcher.runOnce());

    const notes = yield* call(client, "manual_annotations", { sessionId }, Annotations);

    assert.equal(imagesOf(notes.output).length, 1);

    const updated = yield* call(
      client,
      "manual_update",
      {
        documentId,
        baseRevision: 1,
        sections: sections("**Total 15.20**, on top"),
        resolves: [second.body.prompt.id],
      },
      Published,
    );

    assert.equal(updated.data.revision, 2);

    const stale = yield* call(
      client,
      "manual_update",
      { documentId, baseRevision: 1, sections: sections("Total") },
      Conflict,
    );

    assert.equal(stale.output.isError, true);
    assert.equal(stale.data.currentRevision, 2);

    return listed.data.host;
  });

const Publish = Schema.Struct({
  description: Schema.String,
  inputSchema: Schema.Struct({
    required: Schema.Array(Schema.String),
    properties: Schema.Record(
      Schema.String,
      Schema.Struct({ description: Schema.optional(Schema.String) }),
    ),
  }),
});

describe("a generic MCP client (official SDK, no T3)", () => {
  it("is told it can publish with projectKey alone, before it calls anything", () =>
    Effect.gen(function* () {
      const h = yield* harness({ host: "none" });
      const client = yield* sdkClient(h);
      const listed = yield* Effect.promise(() => client.listTools());
      const tool = Arr.findFirst(listed.tools, ({ name }) => name === "manual_publish");
      const publish = yield* tool.pipe(Option.getOrThrow, Schema.decodeUnknownEffect(Publish));
      const { projectKey, threadId } = publish.inputSchema.properties;

      assert.match(client.getInstructions() ?? "", /projectKey .*threadId only when .*T3/u);
      assert.match(publish.description, /projectKey alone, from any MCP client/u);
      assert.match(projectKey?.description ?? "", /Enough on its own/u);
      assert.match(threadId?.description ?? "", /only for a project T3 wakes/u);
      assert.deepEqual(publish.inputSchema.required, ["title", "sections"]);
    }).pipe(Effect.scoped, Effect.runPromise));

  it("publishes, reads images and revises over several rounds with no agent host", () =>
    Effect.gen(function* () {
      const h = yield* harness({ host: "none" });
      const client = yield* sdkClient(h);
      const host = yield* rounds(h, client, "locus");

      assert.equal(host, "none");
      assert.equal(h.t3.read().calls.length, 0, "nothing reached T3");
    }).pipe(Effect.scoped, Effect.runPromise));

  it("treats null optional binding fields as omitted for both publication modes", () =>
    Effect.gen(function* () {
      const h = yield* harness({ host: "none" });
      const client = yield* sdkClient(h);
      const source = { title: "Plan", sections: sections("Total"), threadId: null };

      const first = yield* call(
        client,
        "manual_publish",
        { ...source, projectKey: "locus" },
        Schema.Struct({ sessionId: Schema.String }),
      );

      const second = yield* call(
        client,
        "manual_publish",
        { ...source, sessionId: first.data.sessionId, projectKey: null },
        Published,
      );

      assert.equal(second.data.revision, 1);
    }).pipe(Effect.scoped, Effect.runPromise));

  it("keeps database diagnostics out of MCP tool responses", () =>
    Effect.gen(function* () {
      const h = yield* harness({ host: "none" });
      const client = yield* sdkClient(h);

      h.app.db.exec(`CREATE TEMP TRIGGER fail_write BEFORE INSERT ON documents
        BEGIN SELECT RAISE(ABORT, 'private-storage-diagnostic'); END;`);

      const result = yield* call(
        client,
        "manual_publish",
        { projectKey: "locus", title: "Plan", sections: sections("Total") },
        ErrorBody,
      );

      assert.equal(result.output.isError, true);
      assert.equal(result.data.error, "internal");
      assert.deepEqual(result.output.content, [
        { type: "text", text: '{"error":"internal","message":"Internal error"}' },
      ]);
    }).pipe(Effect.scoped, Effect.runPromise));

  it("on a T3-configured service, a project without t3Project is served to MCP clients only", () =>
    Effect.gen(function* () {
      const projects = [...PROJECTS, { key: "notes", label: "Notes" }];
      const h = yield* harness({ projects });
      const client = yield* sdkClient(h);
      const host = yield* rounds(h, client, "notes");

      assert.equal(host, "t3");

      const sessionless = yield* call(
        client,
        "manual_publish",
        { projectKey: "notes", title: "Plan", sections: sections("Total") },
        Published,
      );

      assert.equal(sessionless.data.revision, 1);

      const withThread = yield* call(
        client,
        "manual_publish",
        {
          projectKey: "notes",
          threadId: "thread-1",
          title: "Plan",
          sections: sections("Total"),
        },
        ErrorBody,
      );

      assert.equal(withThread.data.error, "thread_binding_unavailable");
      assert.equal(h.t3.read().calls.length, 0, "a poll-only project never calls T3");
    }).pipe(Effect.scoped, Effect.runPromise));
});
