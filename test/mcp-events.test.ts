import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  ErrorCode,
  ResourceUpdatedNotificationSchema,
  type McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { Effect, Option, Queue, Schema, type Scope } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient, type HttpClient } from "effect/http";
import * as Str from "effect/String";

import { overHttp, parsed, ReviewAnswer, reviewRoutes } from "./fixtures/reviews.ts";
import { locusWireframePng } from "./fixtures/synth.ts";
import { sendPrompt, startHarness, tool, type Harness } from "./helpers.ts";

/**
 * Optional MCP events with the official SDK client over real HTTP: negotiation, the notification of
 * a new note, recovery after a disconnection and a restart, and who may not have them.
 */

const EVENTS = { "manual-events": "inbox" };

const INBOX = "manual://inbox";

/** MCP's code for an unknown resource (src/mcp/server.ts). */
const RESOURCE_NOT_FOUND = -32002;

const ONE = { concurrency: 1 } as const;

const Inbox = Schema.Struct({
  sessions: Schema.Array(
    Schema.Struct({
      sessionId: Schema.String,
      project: Schema.String,
      pendingAnnotations: Schema.Finite,
    }),
  ),
  next: Schema.optionalKey(Schema.String),
});

const Contents = Schema.Struct({
  contents: Schema.NonEmptyArray(Schema.Struct({ text: Schema.fromJsonString(Inbox) })),
});

const Failure = Schema.Struct({ error: Schema.Struct({ code: Schema.String }) });

const page = (clientId: string) => ({
  clientId,
  kind: "page",
  target: { pageKey: `pk_${clientId}`, projectKey: "locus" },
  page: { fileKind: "NOTE", page: 0 },
});

describe("MCP events (official SDK client)", () => {
  let h: Harness;

  beforeEach(() =>
    startHarness().then((started) => {
      h = started;
    }),
  );
  afterEach(() => h.close());

  const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient>) =>
    program.pipe(Effect.scoped, Effect.provide(FetchHttpClient.layer), Effect.runPromise);

  const note = (clientId: string) =>
    Effect.promise(() => sendPrompt(h, page(clientId), locusWireframePng())).pipe(
      Effect.map(({ body }) => String(body.prompt.sessionId)),
    );

  /** An SDK client, the events it receives, and the line it is on, which a test can cut. */
  const connected = (extra: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      const fetch = yield* FetchHttpClient.Fetch;
      const events = yield* Queue.unbounded<string>();
      const cut = new Set<"down">();

      const transport = new StreamableHTTPClientTransport(new URL("http://manual.test/mcp"), {
        requestInit: { headers: { authorization: `Bearer ${h.agentToken}`, ...extra } },
        // A fixed address whatever port the server restarts on.
        fetch: (_url, init) =>
          cut.has("down") ? Promise.reject(new Error("offline")) : fetch(`${h.url}/mcp`, init),
        reconnectionOptions: {
          initialReconnectionDelay: 20,
          maxReconnectionDelay: 50,
          reconnectionDelayGrowFactor: 1,
          maxRetries: 200,
        },
      });

      const client = new Client({ name: "events-test", version: "1.0.0" });

      client.setNotificationHandler(ResourceUpdatedNotificationSchema, ({ params }) => {
        Queue.offerUnsafe(events, params.uri);
      });

      yield* Effect.acquireRelease(
        Effect.promise(() => client.connect(transport)),
        () => Effect.promise(() => client.close()),
      );

      return { client, events, transport, cut };
    });

  const next = (events: Queue.Dequeue<string>) =>
    Queue.take(events).pipe(Effect.timeout("5 seconds"));

  const inbox = (client: Client, uri = INBOX) =>
    Effect.promise(() => client.readResource({ uri })).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Contents)),
      Effect.map(({ contents }) => contents[0].text),
    );

  const subscribed = (client: Client) =>
    Effect.promise(() => client.subscribeResource({ uri: INBOX }));

  it("tells a subscribed client about a note, which stays unread until it is pulled", () =>
    run(
      Effect.gen(function* () {
        const { client, events } = yield* connected(EVENTS);

        assert.deepEqual(client.getServerCapabilities()?.resources, {
          subscribe: true,
          listChanged: false,
        });

        yield* subscribed(client);

        const sessionId = yield* note("events-0001");

        const heard = yield* next(events);
        const { sessions } = yield* inbox(client);
        const again = yield* inbox(client);

        assert.equal(heard, INBOX);
        assert.deepEqual(sessions, [{ sessionId, project: "locus", pendingAnnotations: 1 }]);
        assert.deepEqual(again, { sessions }, "reading it marks nothing seen");

        const read = yield* Effect.promise(() => tool(h, "manual_annotations", {}));

        const after = yield* inbox(client);

        assert.equal(read.data.annotations.length, 1);
        assert.deepEqual(after, { sessions: [] });
      }),
    ));

  it("catches up on notes that arrived while it was offline and the server restarted", () =>
    run(
      Effect.gen(function* () {
        const { client, cut, events, transport } = yield* connected(EVENTS);

        yield* subscribed(client);
        yield* note("events-0002");
        yield* next(events);

        const session = transport.sessionId;

        cut.add("down");
        yield* Effect.promise(() => h.restart());
        yield* note("events-0003");

        const offline = yield* Queue.size(events);

        cut.delete("down");

        const heard = yield* next(events);

        assert.deepEqual([offline, heard], [0, INBOX]);
        assert.equal(transport.sessionId, session, "the session and its subscription survive");

        const { sessions } = yield* inbox(client);

        assert.equal(sessions.length, 2);
      }),
    ));

  it("pages the inbox, so that no session is out of reach", () =>
    run(
      Effect.gen(function* () {
        const { client } = yield* connected(EVENTS);

        const expected = yield* Effect.forEach(
          Arr.makeBy(101, (index) => `many-${Str.padStart(4, "0")(String(index))}`),
          note,
          ONE,
        );

        const first = yield* inbox(client);
        const rest = yield* inbox(client, first.next);

        assert.equal(rest.next, undefined);
        assert.deepEqual(
          Arr.map([...first.sessions, ...rest.sessions], ({ sessionId }) => sessionId),
          expected,
        );
      }),
    ));

  it("tells of a review that only erased pages, also after a restart, until it is read", () =>
    run(
      Effect.gen(function* () {
        const { client, cut, events } = yield* connected(EVENTS);
        // The server's address changes when it restarts.
        const tablet = () => reviewRoutes(overHttp(h.url, h.deviceToken));

        const local = {
          source: "local",
          title: "Inbox guide",
          pageCount: 3,
          fileSha256: Str.repeat(64)("d"),
        } as const;

        const reviewed = (
          clientId: string,
          pages: ReadonlyArray<number>,
          cleared: ReadonlyArray<number>,
        ) =>
          Effect.gen(function* () {
            const begun = yield* tablet().begin({
              clientId,
              createdAt: "2026-12-18T10:00:00Z",
              ...local,
              pages: Arr.map(pages, (page) => ({ page, clientId: `${clientId}-p${page}` })),
              cleared: Arr.map(cleared, (page) => ({ page })),
            });

            const { review } = yield* parsed(begun, ReviewAnswer);

            yield* Effect.forEach(
              pages,
              (page) =>
                tablet().upload(review.id, page, {
                  clientId: `${clientId}-p${page}`,
                  image: locusWireframePng(),
                }),
              ONE,
            );

            yield* tablet().submit(review.id);

            return review.sessionId;
          });

        const read = Effect.promise(() => tool(h, "manual_annotations", {}));

        yield* subscribed(client);
        yield* reviewed("inbox-mark-0001", [0], []);
        yield* next(events);
        yield* read;

        const sessionId = yield* reviewed("inbox-erase-0001", [], [0]);
        const heard = yield* next(events);
        const { sessions } = yield* inbox(client);

        assert.equal(heard, INBOX);
        assert.deepEqual(
          Arr.map(sessions, (entry) => [entry.sessionId, entry.pendingAnnotations]),
          [[sessionId, 1]],
        );

        yield* read;

        const emptied = yield* inbox(client);

        assert.deepEqual(emptied, { sessions: [] });

        // The stream's last event named the erasure: a newer one, sent while it was down, is news.
        yield* reviewed("inbox-mark-0002", [1], []);
        yield* next(events);
        yield* read;

        cut.add("down");
        yield* Effect.promise(() => h.restart());
        yield* reviewed("inbox-erase-0002", [], [1]);

        const offline = yield* Queue.size(events);

        cut.delete("down");

        const again = yield* next(events);
        const after = yield* inbox(client);

        assert.deepEqual([offline, again], [0, INBOX]);
        assert.deepEqual(
          Arr.map(after.sessions, (entry) => [entry.sessionId, entry.pendingAnnotations]),
          [[sessionId, 1]],
        );
      }),
    ));

  it("tells of an erasure in the order it was submitted, not the order it was begun", () =>
    run(
      Effect.gen(function* () {
        const { client, events } = yield* connected(EVENTS);
        const tablet = reviewRoutes(overHttp(h.url, h.deviceToken));

        const local = {
          source: "local",
          title: "Order guide",
          pageCount: 3,
          fileSha256: Str.repeat(64)("e"),
        } as const;

        const begun = (
          clientId: string,
          pages: ReadonlyArray<number>,
          cleared: ReadonlyArray<number>,
        ) =>
          Effect.gen(function* () {
            const answer = yield* tablet.begin({
              clientId,
              createdAt: "2026-12-18T10:00:00Z",
              ...local,
              pages: Arr.map(pages, (page) => ({ page, clientId: `${clientId}-p${page}` })),
              cleared: Arr.map(cleared, (page) => ({ page })),
            });

            const { review } = yield* parsed(answer, ReviewAnswer);

            yield* Effect.forEach(
              pages,
              (page) =>
                tablet.upload(review.id, page, {
                  clientId: `${clientId}-p${page}`,
                  image: locusWireframePng(),
                }),
              ONE,
            );

            return review.id;
          });

        const read = Effect.promise(() => tool(h, "manual_annotations", {}));

        yield* subscribed(client);

        const marking = yield* begun("order-mark-0001", [0, 1], []);

        yield* tablet.submit(marking);
        yield* next(events);
        yield* read;

        // A is begun before B, and submitted after B was submitted and read.
        const first = yield* begun("order-erase-000a", [], [0]);
        const second = yield* begun("order-erase-000b", [], [1]);

        yield* tablet.submit(second);
        yield* next(events);
        yield* read;
        yield* tablet.submit(first);

        const heard = yield* next(events);
        const { sessions } = yield* inbox(client);

        assert.equal(heard, INBOX);
        assert.deepEqual(
          Arr.map(sessions, (entry) => entry.pendingAnnotations),
          [1],
        );
      }),
    ));

  it("does not let an event id from before submissions were numbered hide a new erasure", () =>
    run(
      Effect.gen(function* () {
        const fetch = yield* FetchHttpClient.Fetch;
        const { client, events, transport } = yield* connected(EVENTS);
        const tablet = reviewRoutes(overHttp(h.url, h.deviceToken));

        const local = {
          source: "local",
          title: "Cursor guide",
          pageCount: 2,
          fileSha256: Str.repeat(64)("c"),
        } as const;

        const marking = yield* Effect.flatMap(
          tablet.begin({
            clientId: "cursor-mark-0001",
            createdAt: "2026-12-18T10:00:00Z",
            ...local,
            pages: [{ page: 0, clientId: "cursor-mark-0001-p0" }],
          }),
          (answer) => parsed(answer, ReviewAnswer),
        );

        yield* tablet.upload(marking.review.id, 0, {
          clientId: "cursor-mark-0001-p0",
          image: locusWireframePng(),
        });
        yield* subscribed(client);
        yield* tablet.submit(marking.review.id);
        yield* next(events);
        yield* Effect.promise(() => tool(h, "manual_annotations", {}));

        // An erasure, the second review submitted.
        const erasing = yield* Effect.flatMap(
          tablet.begin({
            clientId: "cursor-erase-0001",
            createdAt: "2026-12-18T10:01:00Z",
            ...local,
            pages: [],
            cleared: [{ page: 0 }],
          }),
          (answer) => parsed(answer, ReviewAnswer),
        );

        yield* tablet.submit(erasing.review.id);
        yield* next(events);

        // A client that last heard `0-5` before the upgrade: 5 was a review's rowid then, and
        // says nothing of the numbers submissions have now.
        const resumed = yield* Effect.acquireRelease(
          Effect.sync(() => new AbortController()),
          (controller) => Effect.sync(() => controller.abort()),
        );

        const response = yield* Effect.promise(() =>
          fetch(`${h.url}/mcp`, {
            headers: {
              authorization: `Bearer ${h.agentToken}`,
              ...EVENTS,
              accept: "text/event-stream",
              "mcp-session-id": transport.sessionId ?? "",
              "last-event-id": "0-5",
            },
            signal: resumed.signal,
          }),
        );

        const reader = response.body?.getReader();

        assert.ok(reader !== undefined, "an event stream");

        const first = yield* Effect.promise(() => reader.read()).pipe(Effect.timeout("5 seconds"));
        const text = new TextDecoder().decode(first.value);

        assert.equal(response.status, 200);
        assert.match(text, /^id: 0-q2$/mu);
      }),
    ));

  it("gives no inbox, subscription or session to a client that did not ask", () =>
    run(
      Effect.gen(function* () {
        const fetch = yield* FetchHttpClient.Fetch;
        const { client, transport } = yield* connected({});

        // Resources only for the `manual` skill (test/skills.test.ts): nothing to subscribe to.
        assert.deepEqual(client.getServerCapabilities()?.resources, { listChanged: false });
        assert.equal(transport.sessionId, undefined);

        const code = (attempt: Promise<unknown>) =>
          Effect.promise(() =>
            attempt.then(
              () => 0,
              (cause: McpError) => cause.code,
            ),
          );

        const unread = yield* code(client.readResource({ uri: INBOX }));
        const unsubscribed = yield* code(client.subscribeResource({ uri: INBOX }));

        const stream = yield* Effect.promise(() =>
          fetch(`${h.url}/mcp`, { headers: { authorization: `Bearer ${h.agentToken}` } }),
        );

        assert.deepEqual(
          [unread, unsubscribed, stream.status],
          [RESOURCE_NOT_FOUND, ErrorCode.MethodNotFound, 405],
        );
      }),
    ));

  it("binds the session to its agent, its origin and its credential", () =>
    run(
      Effect.gen(function* () {
        const fetch = yield* FetchHttpClient.Fetch;
        const { client, events, transport } = yield* connected(EVENTS);
        const other = h.app.store.createAgentToken("other");
        const id = Option.getOrThrow(Option.fromUndefinedOr(transport.sessionId));

        const get = (token: string, extra: Readonly<Record<string, string>>) =>
          Effect.promise(() =>
            fetch(`${h.url}/mcp`, {
              headers: { ...EVENTS, authorization: `Bearer ${token}`, ...extra },
            }),
          ).pipe(
            Effect.flatMap((response) =>
              Effect.map(
                Effect.promise(() => response.json()).pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(Failure)),
                ),
                ({ error }) => [response.status, error.code],
              ),
            ),
          );

        const refusals = yield* Effect.all(
          [
            get(other.token, { "mcp-session-id": id }),
            get(h.agentToken, {}),
            get(h.deviceToken, { "mcp-session-id": id }),
            get(h.agentToken, { "mcp-session-id": id, origin: "https://evil.example" }),
          ],
          ONE,
        );

        assert.deepEqual(refusals, [
          [404, "session_not_found"],
          [400, "session_required"],
          [401, "unauthorized"],
          [403, "origin_not_allowed"],
        ]);

        yield* subscribed(client);

        const mine = Arr.findFirst(
          h.app.store.listCredentials(),
          ({ name }) => name === "test-agent",
        );

        assert.ok(h.app.store.revokeCredential(Option.getOrThrow(mine).id));
        yield* note("events-0004");

        const heard = yield* Queue.take(events).pipe(Effect.timeoutOption("300 millis"));

        assert.ok(Option.isNone(heard), "a revoked agent hears nothing, on a stream already open");
      }),
    ));
});
