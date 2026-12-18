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
import { FetchHttpClient } from "effect/http";
import * as Str from "effect/String";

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

  const run = <A, E>(program: Effect.Effect<A, E, Scope.Scope>) =>
    program.pipe(Effect.scoped, Effect.runPromise);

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
