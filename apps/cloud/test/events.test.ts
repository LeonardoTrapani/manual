import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ResourceUpdatedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { Effect, Fiber, Option, Queue, Schema } from "effect";
import * as Arr from "effect/Array";
import { FetchHttpClient } from "effect/http";
import { pngOfSize } from "manual/test/fixtures/memory.ts";

import {
  call,
  decoded,
  mcpClient,
  operator,
  pageNote,
  provisioned,
  PROJECT,
  sendNote,
} from "./fixtures/clients.ts";
import { run, runningStack, stateDirectory } from "./fixtures/stack.ts";

/**
 * Optional MCP events (docs/EVENTS.md) on workerd: the event stream passes the gateway and stays
 * open on the space's Durable Object. The official SDK is the client.
 */

const INBOX = "manual://inbox";

const Annotations = Schema.Struct({ annotations: Schema.Array(Schema.Unknown) });

/** A subscribed client, the events it hears, and its network, which a test can cut. */
const subscriber = (url: string, token: string) =>
  Effect.gen(function* () {
    const fetch = yield* FetchHttpClient.Fetch;
    const events = yield* Queue.unbounded<string>();
    const line = { down: false, streams: new Set<AbortController>() };

    const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}`, "manual-events": "inbox" } },
      fetch: (input, init) => {
        if (line.down) return Promise.reject(new Error("offline"));

        const cut = new AbortController();

        line.streams.add(cut);

        return fetch(input, { ...init, signal: cut.signal });
      },
      reconnectionOptions: {
        initialReconnectionDelay: 50,
        maxReconnectionDelay: 100,
        reconnectionDelayGrowFactor: 1,
        maxRetries: 200,
      },
    });

    const client = new Client({ name: "events-smoke", version: "1.0.0" });

    client.setNotificationHandler(ResourceUpdatedNotificationSchema, ({ params }) => {
      Queue.offerUnsafe(events, params.uri);
    });

    yield* Effect.acquireRelease(
      Effect.promise(() => client.connect(transport)),
      () => Effect.promise(() => client.close()),
    );
    yield* Effect.promise(() => client.subscribeResource({ uri: INBOX }));

    const cut = Effect.sync(() => {
      line.down = true;
      line.streams.forEach((stream) => stream.abort());
      line.streams.clear();
    });

    const restore = Effect.sync(() => {
      line.down = false;
    });

    const heard = Queue.take(events).pipe(Effect.timeoutOption("10 seconds"));

    return { events, heard, cut, restore };
  });

const Credentials = Schema.Struct({
  credentials: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })),
});

/** A session's event stream as it is on the wire, read to its end: what it said, once it ended. */
const wholeStream = (url: string, token: string) =>
  Effect.gen(function* () {
    const fetch = yield* FetchHttpClient.Fetch;

    const headers = {
      authorization: `Bearer ${token}`,
      "manual-events": "inbox",
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };

    const started = yield* Effect.promise(() =>
      fetch(`${url}/mcp`, {
        method: "POST",
        headers,
        body: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
      }),
    );

    const session = Option.getOrThrow(Option.fromNullOr(started.headers.get("mcp-session-id")));

    const stream = yield* Effect.promise(() =>
      fetch(`${url}/mcp`, { headers: { ...headers, "mcp-session-id": session } }),
    );

    assert.equal(stream.status, 200);

    // Far less than the 20 s between two signs of life, at which it would end by itself.
    return yield* Effect.promise(() => stream.text()).pipe(
      Effect.timeoutOption("10 seconds"),
      Effect.forkScoped,
    );
  });

describe("MCP events on workerd", () => {
  it("go on after the space's settings changed, on the one stream the space knows of", () =>
    run(
      Effect.gen(function* () {
        const url = yield* Effect.flatMap(stateDirectory, runningStack);
        const leo = yield* provisioned(url, "Leo");
        const mine = yield* subscriber(url, leo.agent);
        const old = yield* wholeStream(url, leo.agent);

        const updated = yield* operator(url, "PUT", `/spaces/${leo.space}`, {
          label: "Leo",
          projects: [PROJECT, { key: "casa", label: "Casa" }],
        });

        const ended = yield* Fiber.join(old);

        yield* sendNote(url, leo.device, { meta: pageNote("events-0001"), image: pngOfSize(64) });

        const heard = yield* mine.heard;
        const again = yield* Queue.take(mine.events).pipe(Effect.timeoutOption("1 second"));

        assert.equal(updated.status, 200);
        assert.ok(Option.isSome(ended), "the stream of the space as it was is closed");
        assert.deepEqual([heard, again], [Option.some(INBOX), Option.none()]);

        // A revoked agent's stream ends at once too.
        const open = yield* wholeStream(url, leo.agent);
        const path = `/spaces/${leo.space}/credentials`;

        const { credentials } = yield* Effect.flatMap(operator(url, "GET", path), (answer) =>
          decoded(answer, Credentials),
        );

        const agent = Arr.findFirst(credentials, ({ kind }) => kind === "agent");

        yield* operator(url, "DELETE", `${path}/${Option.getOrThrow(agent).id}`);

        const silenced = yield* Fiber.join(open);

        assert.ok(Option.isSome(silenced), "the revoked agent's stream is closed");
      }),
    ));

  it("reach the space's own subscriber, also after its connection broke, and nobody else's", () =>
    run(
      Effect.gen(function* () {
        const url = yield* Effect.flatMap(stateDirectory, runningStack);
        const leo = yield* provisioned(url, "Leo");
        const mia = yield* provisioned(url, "Mia");
        const mine = yield* subscriber(url, leo.agent);
        const hers = yield* subscriber(url, mia.agent);

        const note = (clientId: string) =>
          sendNote(url, leo.device, { meta: pageNote(clientId), image: pngOfSize(64) });

        yield* note("events-0001");

        const first = yield* mine.heard;

        yield* mine.cut;
        yield* note("events-0002");
        yield* mine.restore;

        const second = yield* mine.heard;
        const others = yield* Queue.size(hers.events);

        // The events said when to look. What there is to read waited in the space.
        const agent = yield* mcpClient(url, leo.agent);
        const { data } = yield* call(agent, "manual_annotations", {}, Annotations);

        assert.deepEqual([first, second], [Option.some(INBOX), Option.some(INBOX)]);
        assert.equal(others, 0);
        assert.equal(data.annotations.length, 2);
      }),
    ));
});
