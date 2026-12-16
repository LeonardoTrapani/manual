import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { NodeServices } from "@effect/platform-node";
import { Effect, Exit, Option, Schema, Scope } from "effect";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { LIMITS } from "manual/src/protocol/device.ts";
import { pngInfo } from "manual/src/render/png.ts";
import { locusWireframePng } from "manual/test/fixtures/synth.ts";

import { parseToken } from "../src/spaceId.ts";
import {
  call,
  createSpace,
  decoded,
  deviceGet,
  mcpClient,
  operator,
  pageNote,
  pair,
  pairingCode,
  PROJECT,
  provisioned,
  refusal,
  request,
  sendNote,
  type Answer,
} from "./fixtures/clients.ts";
import { noisePng } from "./fixtures/noisePng.ts";
import { OPERATOR_TOKEN, run, runningStack, stateDirectory } from "./fixtures/stack.ts";

/**
 * What one Worker for several spaces must never get wrong, on workerd: who reads what, the
 * protocol's largest images, and one note per upload whatever happens to the request.
 */

const Sent = Schema.Struct({
  prompt: Schema.Struct({ id: Schema.String, sessionId: Schema.String }),
  replayed: Schema.Boolean,
});

const Published = Schema.Struct({ documentId: Schema.String });

const Listed = Schema.Struct({
  sessions: Schema.Array(Schema.Struct({ sessionId: Schema.String })),
});

const Notes = Schema.Struct({
  annotations: Schema.Array(Schema.Struct({ id: Schema.String })),
  remaining: Schema.Finite,
});

const Credentials = Schema.Struct({
  credentials: Schema.Array(
    Schema.Struct({ id: Schema.String, kind: Schema.String, name: Schema.String }),
  ),
});

/** One request after the other. */
const ONE = { concurrency: 1 } as const;

const statusOf = (answer: Answer) => answer.status;

const post = (url: string, token: string) => request(url, { method: "POST", token, body: "{}" });

/** The same credential, sent to another space. */
const redirected = (credential: string, space: string) =>
  `${Option.getOrThrow(parseToken(credential)).secret}.${space}`;

describe("Manual Cloud with several spaces", () => {
  const scope = Scope.makeUnsafe();
  const stack = { url: "" };

  before(() =>
    stateDirectory.pipe(
      Effect.flatMap(runningStack),
      Effect.tap((url) =>
        Effect.sync(() => {
          stack.url = url;
        }),
      ),
      Scope.provide(scope),
      Effect.provide(NodeServices.layer),
      Effect.runPromise,
    ),
  );

  after(() => Effect.runPromise(Scope.close(scope, Exit.void)));

  it("keeps spaces apart: another space's credentials, notes and documents do not exist", () =>
    run(
      Effect.gen(function* () {
        const { url } = stack;
        const one = yield* provisioned(url, "Uno");
        const two = yield* provisioned(url, "Due");
        const note = { meta: pageNote("mine-0001"), image: locusWireframePng() };

        const sent = yield* Effect.flatMap(sendNote(url, one.device, note), (answer) =>
          decoded(answer, Sent),
        );

        const mine = yield* mcpClient(url, one.agent);
        const theirs = yield* mcpClient(url, two.agent);
        const { sessionId } = sent.prompt;

        const { data } = yield* call(
          mine,
          "manual_publish",
          { sessionId, title: "Uno", sections: [{ id: "a", title: "A", body: "Riservato" }] },
          Published,
        );

        const section = `/documents/${data.documentId}/revisions/1/sections/a.png`;

        const paths = [
          `/prompts/${sent.prompt.id}`,
          `/prompts/${sent.prompt.id}/image`,
          `/sessions/${sessionId}`,
          `/documents/${data.documentId}`,
          section,
        ];

        const own = yield* Effect.forEach(paths, (path) => deviceGet(url, one.device, path), ONE);
        const other = yield* Effect.forEach(paths, (path) => deviceGet(url, two.device, path), ONE);

        assert.deepEqual(Arr.map(own, statusOf), [200, 200, 200, 200, 200]);
        assert.deepEqual(Arr.map(other, statusOf), [404, 404, 404, 404, 404]);

        const listed = yield* call(theirs, "manual_list", {}, Listed);

        const refused = yield* call(
          theirs,
          "manual_list",
          { documentId: data.documentId },
          Schema.Struct({ error: Schema.String }),
        );

        // Their own sample is the only session they see.
        assert.deepEqual(
          [
            Arr.map(listed.data.sessions, (session) => session.sessionId === sessionId),
            refused.data.error,
          ],
          [[false], "not_found"],
        );

        const moved = yield* Effect.all(
          [
            deviceGet(url, redirected(one.device, two.space), "/projects"),
            post(`${url}/mcp`, redirected(one.agent, two.space)),
            deviceGet(url, redirected(one.device, "ZZZZZZ"), "/projects"),
            deviceGet(url, Option.getOrThrow(parseToken(one.device)).secret, "/projects"),
          ],
          ONE,
        );

        assert.deepEqual(Arr.map(moved, statusOf), [401, 401, 401, 401]);

        const again = yield* Effect.flatMap(sendNote(url, two.device, note), (answer) =>
          decoded(answer, Sent),
        );

        assert.equal(again.replayed, false, "the same clientId is another note in another space");
        assert.notEqual(again.prompt.id, sent.prompt.id);
      }),
    ));

  it("keeps roles apart: tablet, agent and operator each open only their own routes", () =>
    run(
      Effect.gen(function* () {
        const { url } = stack;
        const { agent, device, space } = yield* provisioned(url, "Ruoli");

        const refused = yield* Effect.all(
          [
            post(`${url}/mcp`, device),
            deviceGet(url, agent, "/projects"),
            post(`${url}/mcp`, OPERATOR_TOKEN),
            deviceGet(url, OPERATOR_TOKEN, "/projects"),
            deviceGet(url, `${OPERATOR_TOKEN}.${space}`, "/projects"),
            operator(url, "GET", "/spaces", {}, device),
            operator(url, "POST", `/spaces/${space}/agent-tokens`, { name: "x" }, agent),
            request(`${url}/v1/admin/spaces`, {}),
          ],
          ONE,
        );

        assert.deepEqual(
          Arr.map(refused, statusOf),
          Arr.makeBy(8, () => 401),
        );

        const signUp = yield* Effect.all(
          [pair(url, "ABCD-EFGH"), request(`${url}/v1/spaces`, { method: "POST", body: "{}" })],
          ONE,
        );

        assert.deepEqual(Arr.map(signUp, statusOf), [401, 404]);
      }),
    ));

  it("gives and takes credentials: codes work once, a revoked tablet stops at once", () =>
    run(
      Effect.gen(function* () {
        const { url } = stack;
        const { agent, device, deviceId, space } = yield* provisioned(url, "Chiavi");
        const code = yield* pairingCode(url, space);
        const typed = Str.replaceAll("-", " ")(Str.toLowerCase(code));
        const first = yield* pair(url, typed);
        const second = yield* pair(url, code);

        assert.equal(first.status, 201);
        const secondRefusal = yield* refusal(second);

        assert.deepEqual(secondRefusal, [401, "invalid_pairing_code"]);

        const path = `/spaces/${space}/credentials`;

        const listed = yield* Effect.flatMap(operator(url, "GET", path), (answer) =>
          decoded(answer, Credentials),
        );

        assert.deepEqual(
          Arr.map(listed.credentials, ({ kind, name }) => `${kind} ${name}`),
          ["device Nomad", "agent Chiavi", "device Nomad"],
        );

        const revoked = yield* operator(url, "DELETE", `${path}/${deviceId}`);
        const twice = yield* operator(url, "DELETE", `${path}/${deviceId}`);

        const left = yield* Effect.flatMap(operator(url, "GET", path), (answer) =>
          decoded(answer, Credentials),
        );

        assert.deepEqual([revoked.status, twice.status], [204, 404]);
        assert.deepEqual(
          Arr.map(left.credentials, ({ id }) => id),
          Arr.filter(
            Arr.map(listed.credentials, ({ id }) => id),
            (id) => id !== deviceId,
          ),
          "only what still opens something is listed",
        );

        const stopped = yield* deviceGet(url, device, "/projects");

        assert.equal(stopped.status, 401);
        yield* mcpClient(url, agent);
      }),
    ));

  it("locks pairing after ten wrong codes, in that space only", () =>
    run(
      Effect.gen(function* () {
        const { url } = stack;
        const guessed = yield* createSpace(url, "Forzato");
        const quiet = yield* createSpace(url, "Tranquillo");
        const code = yield* pairingCode(url, guessed);
        const other = yield* pairingCode(url, quiet);

        const wrong = yield* Effect.forEach(
          Arr.range(1, 10),
          () => pair(url, `${guessed}-0000-0000`),
          ONE,
        );

        assert.deepEqual(Arr.dedupe(Arr.map(wrong, statusOf)), [401]);

        const locked = yield* Effect.flatMap(pair(url, code), refusal);
        const open = yield* pair(url, other);

        assert.deepEqual(locked, [429, "pairing_locked"]);
        assert.equal(open.status, 201);
      }),
    ));

  it("takes two images of 10 MiB in one note, draws one, and refuses a byte more", () =>
    run(
      Effect.gen(function* () {
        const { url } = stack;
        const { agent, device } = yield* provisioned(url, "Grande");
        const image = noisePng(LIMITS.imageBytes);
        const note = { meta: pageNote("large-0001"), image, page: image };

        const { prompt } = yield* Effect.flatMap(sendNote(url, device, note), (answer) =>
          decoded(answer, Sent),
        );

        const stored = yield* deviceGet(url, device, `/prompts/${prompt.id}/image`);

        assert.ok(Buffer.from(stored.bytes).equals(image));

        const client = yield* mcpClient(url, agent);
        const read = yield* call(client, "manual_annotations", { includePageImages: true }, Notes);

        assert.deepEqual(
          Arr.map(read.images, (bytes) => bytes.equals(image)),
          [true, true],
        );

        const { data } = yield* call(
          client,
          "manual_publish",
          {
            sessionId: prompt.sessionId,
            title: "Grande",
            sections: [{ id: "a", title: "A", body: `![grande](annotation:${prompt.id})` }],
          },
          Published,
        );

        const path = `/documents/${data.documentId}/revisions/1/sections/a.png`;
        const drawn = yield* deviceGet(url, device, path);

        assert.equal(drawn.status, 200);
        assert.ok(Option.exists(pngInfo(drawn.bytes), ({ width }) => width === 1404));
        assert.ok(drawn.bytes.byteLength > 1024 * 1024, "the noise itself is in the drawing");

        const over = yield* sendNote(url, device, {
          meta: pageNote("large-0002"),
          image: noisePng(LIMITS.imageBytes + 1),
        });

        const overRefusal = yield* refusal(over);

        assert.deepEqual(overRefusal, [413, "image_too_large"]);
      }),
    ));

  it("makes one note of an upload sent twice at once, interrupted, repeated or changed", () =>
    run(
      Effect.gen(function* () {
        const { url } = stack;
        const { agent, device } = yield* provisioned(url, "Ripeti");
        const note = { meta: pageNote("again-0001"), image: noisePng(LIMITS.imageBytes) };
        const send = sendNote(url, device, note);

        yield* Effect.timeoutOption(send, "5 millis");

        const both = yield* Effect.all([send, send], { concurrency: 2 });
        const bodies = yield* Effect.forEach(both, (answer) => decoded(answer, Sent), ONE);

        assert.equal(Arr.dedupe(Arr.map(bodies, (body) => body.prompt.id)).length, 1);

        const changed = yield* sendNote(url, device, { ...note, image: locusWireframePng() });

        const changedRefusal = yield* refusal(changed);

        assert.deepEqual(changedRefusal, [409, "idempotency_conflict"]);

        const client = yield* mcpClient(url, agent);
        const read = yield* call(client, "manual_annotations", {}, Notes);

        assert.deepEqual([read.data.annotations.length, read.data.remaining], [1, 0]);
      }),
    ));

  it("answers the operator's mistakes without changing anything", () =>
    run(
      Effect.gen(function* () {
        const { url } = stack;
        const { device, space } = yield* provisioned(url, "Progetti");
        const twice = { label: "x", projects: [PROJECT, PROJECT] };

        const refused = yield* Effect.all(
          [
            operator(url, "POST", "/spaces", { label: "x", projects: [] }),
            operator(url, "PUT", `/spaces/${space}`, twice),
            operator(url, "PUT", "/spaces/ZZZZZZ", { label: "x", projects: [PROJECT] }),
            operator(url, "POST", "/spaces/ZZZZZZ/pairing-codes"),
            operator(url, "POST", "/spaces/nope/pairing-codes"),
            operator(url, "PATCH", "/spaces"),
          ],
          ONE,
        );

        assert.deepEqual(Arr.map(refused, statusOf), [422, 422, 404, 404, 404, 404]);

        const replaced = yield* operator(url, "PUT", `/spaces/${space}`, {
          label: "Progetti",
          projects: [{ key: "casa", label: "Casa" }],
        });

        const projects = yield* deviceGet(url, device, "/projects");

        assert.equal(replaced.status, 200);
        assert.match(new TextDecoder().decode(projects.bytes), /"key":"casa"/u);
      }),
    ));
});
