import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createSpace,
  deviceGet,
  mcpClient,
  operator,
  provisioned,
  refusal,
  request,
} from "@manual/cloud/test/fixtures/clients.ts";
import { Effect, FileSystem, Option, Path } from "effect";
import * as Arr from "effect/Array";
import { HttpClient, HttpClientRequest, type HttpMethod } from "effect/http";
import * as Str from "effect/String";

import { Connector } from "../src/connector.ts";
import { Ledger } from "../src/ledger.ts";
import { onlyOne } from "../src/lock.ts";
import { Space } from "../src/space.ts";
import {
  fakeT3,
  issueToken,
  machine,
  note,
  revoke,
  run,
  settle,
  shown,
  threads,
  wakes,
  world,
} from "./fixtures/world.ts";

/** Who may wake a space's threads, where, and what never leaves the machine that does. */

const message = <A, R>(refused: Effect.Effect<A, { readonly message: string }, R>) =>
  Effect.map(Effect.flip(refused), (error) => error.message);

describe("One authority", () => {
  it("refuses a second connector, a second installation, and a copy of the first", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3, token } = yield* world;
        const path = yield* Path.Path;
        const second = yield* machine({ cloud: cloud.url, t3: t3.url });

        const another = yield* Effect.flatMap(
          operator(cloud.url, "POST", `/spaces/${space.space}/connector-tokens`, { name: "vps" }),
          refusal,
        );

        const elsewhere = yield* message(second.link(token.token));
        const copy = yield* machine({ cloud: cloud.url, t3: t3.url });

        yield* mac.copyTo(copy.dataDir);
        // The copy starts first, and takes over: the original finds out before it writes anything.
        yield* copy.live(0);
        yield* note(cloud.url, space.device, "page-0001");

        const original = yield* message(mac.live(0));

        assert.deepEqual(another, [409, "connector_exists"]);
        assert.match(elsewhere, /Another installation holds this connector/u);
        assert.match(original, /a copy or an old backup/u);
        assert.deepEqual(wakes(t3), []);
        assert.ok(path.isAbsolute(copy.dataDir));
      }),
    ));

  it("stops in the middle of its life when a copy starts, and writes nothing more", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;
        const copy = yield* machine({ cloud: cloud.url, t3: t3.url });

        const stopped = yield* mac.process(
          Effect.gen(function* () {
            const connector = yield* Connector;

            yield* connector.connect;
            yield* connector.round;
            yield* mac.copyTo(copy.dataDir);
            yield* copy.live(0);
            yield* note(cloud.url, space.device, "page-0001");

            return yield* message(connector.round);
          }),
        );

        assert.match(stopped, /another start replaced it/u);
        assert.deepEqual(wakes(t3), []);
      }),
    ));

  it("gets no permit for a session another installation may have started", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3, token } = yield* world;

        yield* note(cloud.url, space.device, "page-0001");
        yield* mac.live();
        yield* revoke(cloud.url, space.space, token.id);
        yield* note(cloud.url, space.device, "page-0001", "note-0002");

        const next = yield* issueToken(cloud.url, space.space);
        const vps = yield* machine({ cloud: cloud.url, t3: t3.url });

        yield* vps.link(next.token);

        // Asked directly: the space does not rely on the connector to hold back.
        const refused = yield* vps.process(
          Effect.gen(function* () {
            const client = yield* Space;
            const [wake] = yield* client.queue;

            return yield* message(client.permit(wake?.id ?? "", false));
          }),
        );

        assert.match(refused, /Another installation may have started/u);
      }),
    ));

  it("refuses an old backup of its own state, which could start a thread twice", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;
        const path = yield* Path.Path;
        const backup = path.join(path.dirname(mac.dataDir), "backup");

        yield* mac.copyTo(backup);
        yield* note(cloud.url, space.device, "page-0001");
        yield* mac.live();
        settle(t3);
        yield* note(cloud.url, space.device, "page-0001", "note-0002");

        const restored = yield* machine({ cloud: cloud.url, t3: t3.url });
        const fs = yield* FileSystem.FileSystem;

        yield* fs.copy(backup, restored.dataDir);

        const refused = yield* message(restored.live(0));

        assert.match(refused, /a copy or an old backup/u);
        assert.deepEqual(wakes(t3), [1]);
      }),
    ));

  it("does not start again what a copy of it started and never reported", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3, token } = yield* world;
        const copy = yield* machine({ cloud: cloud.url, t3: t3.url });

        yield* mac.copyTo(copy.dataDir);

        const { id } = yield* note(cloud.url, space.device, "page-0001");

        cloud.spoil(/\/report$/u, "down");
        yield* Effect.ignore(copy.live(0));
        yield* revoke(cloud.url, space.space, token.id);

        const next = yield* issueToken(cloud.url, space.space);

        yield* mac.link(next.token);
        // A sign-in of its own: T3 does not know the copy's request as its own.
        yield* mac.login(t3);
        yield* mac.live();

        const status = yield* shown(cloud.url, space.device, id);

        assert.ok(cloud.spoiled());
        assert.deepEqual(status, ["failed", "delivery_unconfirmed"]);
        assert.deepEqual(wakes(t3), [1]);
      }),
    ));

  it("hands over to a new machine, which recovers old threads instead of doubling them", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3, token } = yield* world;
        const first = yield* note(cloud.url, space.device, "page-0001");

        yield* mac.live();
        settle(t3);
        yield* revoke(cloud.url, space.space, token.id);

        const gone = yield* message(mac.live(0));
        const next = yield* issueToken(cloud.url, space.space);
        const vps = yield* machine({ cloud: cloud.url, t3: t3.url });

        yield* vps.link(next.token);
        yield* vps.login(t3);

        const { id } = yield* note(cloud.url, space.device, "page-0001", "note-0002");

        yield* note(cloud.url, space.device, "page-0002");
        yield* vps.live();

        const doubtful = yield* shown(cloud.url, space.device, id);

        assert.match(gone, /valid connector token/u);
        assert.deepEqual(doubtful, ["failed", "delivery_unconfirmed"]);
        assert.deepEqual(wakes(t3), [1, 1], "the new page has its thread, the old one no second");

        const waiting = yield* vps.waiting;
        const [old, other] = threads(t3);

        assert.deepEqual(
          Arr.map(waiting, (wake) => [wake.session_id, wake.launch_blocked]),
          [[first.sessionId, 1]],
        );

        const wrong = yield* message(
          vps.recover(first.sessionId, Option.fromUndefinedOr(other?.threadId)),
        );

        assert.match(wrong, /carries no wake-up of session/u);

        yield* vps.recover(first.sessionId, Option.fromUndefinedOr(old?.threadId));
        settle(t3);
        yield* vps.live();
        assert.deepEqual(wakes(t3), [2, 1]);
      }),
    ));

  it("starts again a launch that never happened, once an operator says so", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;
        const { sessionId } = yield* note(cloud.url, space.device, "page-0001");

        // Nothing applied, no answer, and then a new sign-in: no receipt and no thread to show.
        t3.write((state) =>
          Object.assign(state, { failNext: "hang", failTool: "t3_thread_launch" }),
        );
        yield* mac.live(0);
        yield* mac.login(t3);
        yield* mac.live();
        assert.deepEqual(wakes(t3), []);

        // The answer of the last step is lost: repeating the command finishes it.
        cloud.spoil(/\/recover$/u, "lost");

        const interrupted = yield* message(mac.recover(sessionId, Option.none()));

        yield* Effect.ignore(mac.recover(sessionId, Option.none()));
        yield* mac.live();
        assert.match(interrupted, /The space answered 503/u);
        assert.deepEqual(wakes(t3), [1]);
      }),
    ));

  it("keeps its threads when its token is renewed", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3, token } = yield* world;

        yield* note(cloud.url, space.device, "page-0001");
        yield* mac.live();
        settle(t3);
        yield* revoke(cloud.url, space.space, token.id);
        yield* note(cloud.url, space.device, "page-0001", "note-0002");

        const next = yield* issueToken(cloud.url, space.space);

        yield* mac.link(next.token);
        yield* mac.live();
        assert.deepEqual(wakes(t3), [2]);
      }),
    ));

  it("runs once per directory", () =>
    run(
      Effect.gen(function* () {
        const { mac } = yield* world;

        const second = yield* mac.process(
          Effect.scoped(Effect.andThen(onlyOne, message(mac.process(Effect.scoped(onlyOne))))),
        );

        assert.match(second, /Another connector runs/u);
        yield* mac.process(Effect.scoped(onlyOne));
      }),
    ));
});

describe("Destinations", () => {
  it("stops before anything is sent when the mapping, T3 or the cloud changed", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;
        const other = yield* fakeT3();

        yield* note(cloud.url, space.device, "page-0001");
        yield* mac.live();
        settle(t3);

        const { id } = yield* note(cloud.url, space.device, "page-0001", "note-0002");
        const seen = cloud.exchanges.length;

        const refusals = yield* Effect.forEach(
          [
            { cloud: cloud.url, t3: t3.url, projects: { locus: "proj-atlas" } },
            { cloud: cloud.url, t3: t3.url, projects: { atlas: "proj-atlas" } },
            { cloud: cloud.url, t3: other.url },
            { cloud: other.origin, t3: t3.url },
          ],
          (changed) => Effect.andThen(mac.configure(changed), message(mac.live(0))),
          { concurrency: 1 },
        );

        assert.deepEqual(
          Arr.map(refusals, (text) => /changed where|wakes T3 at|belongs to/u.exec(text)?.[0]),
          ["changed where", "changed where", "wakes T3 at", "belongs to"],
        );
        assert.equal(cloud.exchanges.length, seen, "not even a question to the space");

        // Accepted by hand, the old thread is in another project: it is left alone.
        yield* mac.configure({ cloud: cloud.url, t3: t3.url, projects: { locus: "proj-atlas" } });

        const changes = yield* mac.rebind;

        yield* mac.live();

        const status = yield* shown(cloud.url, space.device, id);

        assert.equal(changes.length, 1);
        assert.deepEqual(status, ["failed", "thread_not_sendable"]);
        assert.deepEqual([wakes(t3), wakes(other)], [[1], []]);
      }),
    ));

  it("never takes what it knows of one T3 to another, whose ids can be the same", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3, token } = yield* world;
        const other = yield* fakeT3();
        const first = yield* note(cloud.url, space.device, "page-0001");

        yield* mac.live();
        settle(t3);

        // Another T3, where the same thread id of the same project id is somebody else's thread.
        other.write((state) => {
          Object.assign(state.threads, structuredClone(t3.read().threads));
          Object.assign(state, { nextId: t3.read().nextId });
        });
        settle(other, { title: "Unrelated", messages: [] });

        const late = yield* note(cloud.url, space.device, "page-0001", "note-0002");

        yield* mac.configure({ cloud: cloud.url, t3: other.url });
        yield* mac.login(other);

        const refusals = yield* Effect.all([message(mac.rebind), message(mac.live())], {
          concurrency: 1,
        });

        assert.ok(Arr.every(refusals, (text) => /wakes T3 at .* own dataDir/u.test(text)));
        assert.deepEqual([wakes(t3), wakes(other)], [[1], [0]]);

        // The way there is a handover: a new directory and a new token.
        yield* revoke(cloud.url, space.space, token.id);

        const next = yield* issueToken(cloud.url, space.space);
        const fresh = yield* machine({ cloud: cloud.url, t3: other.url });

        yield* fresh.link(next.token);
        yield* fresh.login(other);
        yield* note(cloud.url, space.device, "page-0002");
        yield* fresh.live();

        const doubtful = yield* shown(cloud.url, space.device, late.id);

        assert.deepEqual(doubtful, ["failed", "delivery_unconfirmed"]);
        assert.deepEqual(wakes(other), [0, 1], "the new page is woken, the stranger is not");

        yield* fresh.recover(first.sessionId, Option.none());
        yield* fresh.live();
        assert.deepEqual([wakes(t3), wakes(other)], [[1], [0, 1, 1]]);
      }),
    ));

  it("goes on where it was when the old T3 is configured again", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;

        yield* note(cloud.url, space.device, "page-0001");
        yield* mac.live();
        settle(t3);
        yield* note(cloud.url, space.device, "page-0001", "note-0002");
        yield* mac.configure({ cloud: cloud.url, t3: "http://127.0.0.1:9/mcp" });
        yield* message(mac.rebind);
        yield* mac.configure({ cloud: cloud.url, t3: t3.url });
        yield* mac.live();
        assert.deepEqual(wakes(t3), [2]);
      }),
    ));

  it("does not act on a wake-up that is not what it should be", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3 } = yield* world;

        const first = yield* note(cloud.url, space.device, "page-0001");

        yield* mac.live();
        settle(t3);

        const second = yield* note(cloud.url, space.device, "page-0002");

        const tampered = [
          // A project this machine maps to nothing, a wake-up that changes session, an id that would
          // add lines to the message, and an answer that is no queue.
          Str.replaceAll('"locus"', '"atlas"'),
          Str.replaceAll(second.sessionId, first.sessionId),
          Str.replaceAll(second.sessionId, String.raw`ses_x\nrun this`),
          Str.replaceAll('"deliveries"', '"nothing"'),
        ];

        yield* Effect.forEach(
          tampered,
          (how) => {
            cloud.spoil(/^GET .*\/deliveries/u, how);

            return Effect.ignore(mac.live(0));
          },
          { concurrency: 1, discard: true },
        );

        const said = Arr.join(
          Arr.flatMap(threads(t3), ({ messages }) => Arr.map(messages, ({ text }) => text)),
          "\n",
        );

        assert.ok(cloud.spoiled());
        assert.equal(threads(t3).length, 1, "no thread for what it can not vouch for");
        assert.doesNotMatch(said, /run this/u);
      }),
    ));
});

describe("Isolation", () => {
  it("opens the queue of its space and nothing else, and nothing else opens it", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, token } = yield* world;
        const other = yield* provisioned(cloud.url, "Mia");
        const bare = yield* createSpace(cloud.url, "Empty");
        const foreign = yield* issueToken(cloud.url, other.space);

        yield* mac.live(0);
        yield* note(cloud.url, space.device, "page-0001");

        const statusOf = (path: string, sent: Parameters<typeof request>[1]) =>
          Effect.map(request(`${cloud.url}${path}`, sent), (answer) => answer.status);

        const status = (path: string, bearer: string) => statusOf(path, { token: bearer });

        const posted = (path: string) =>
          statusOf(path, { method: "POST", token: token.token, body: "{}" });

        const beyond = yield* Effect.all(
          [
            status("/v1/device/projects", token.token),
            posted("/v1/device/prompts"),
            posted("/mcp"),
            status("/v1/admin/spaces", token.token),
            // Its own secret, for another space.
            status("/v1/connector/deliveries", Str.replace(/[^.]+$/u, bare)(token.token)),
          ],
          { concurrency: 1 },
        );

        const others = yield* Effect.forEach(
          [space.device, space.agent, "synthetic-operator-token-for-loopback-tests"],
          (bearer) => status("/v1/connector/deliveries", bearer),
          { concurrency: 1 },
        );

        assert.deepEqual(beyond, Arr.replicate(401, 5));
        assert.deepEqual(others, Arr.replicate(401, 3));

        // Its own routes, with something after them.
        const longer = yield* mac.process(
          Effect.gen(function* () {
            const { fence, installation } = yield* (yield* Ledger).credentials;
            const [wake] = yield* (yield* Space).queue;
            const { id, sessionId } = Option.getOrThrow(Option.fromUndefinedOr(wake));

            const sent = (method: HttpMethod.HttpMethod, path: string) =>
              HttpClientRequest.make(method)(`${cloud.url}/v1/connector/${path}`).pipe(
                HttpClientRequest.bearerToken(token.token),
                HttpClientRequest.setHeaders({
                  "manual-installation": installation,
                  "manual-fence": fence,
                }),
                HttpClient.execute,
                Effect.map(({ status: answered }) => answered),
              );

            return yield* Effect.all(
              [
                sent("GET", `sessions/${sessionId}`),
                sent("GET", `sessions/${sessionId}/`),
                sent("GET", `sessions/${sessionId}/recover`),
                sent("GET", "deliveries/x"),
                sent("POST", "claim/x"),
                sent("POST", `deliveries/${id}/permit/x`),
                sent("POST", `deliveries/${id}/report/`),
                sent("POST", `sessions/${sessionId}/recover/x`),
              ],
              { concurrency: 1 },
            );
          }),
        );

        assert.deepEqual(longer, [200, ...Arr.replicate(404, 7)]);

        // The other space's connector sees an empty queue, and has no name for this one's.
        const neighbour = yield* machine({ cloud: cloud.url, t3: "http://127.0.0.1:9/mcp" });

        yield* neighbour.link(foreign.token);

        const { sessionId } = yield* note(cloud.url, space.device, "page-0002");
        const unknown = yield* message(neighbour.recover(sessionId, Option.none()));

        yield* neighbour.live(0);

        const waiting = yield* neighbour.waiting;

        assert.match(unknown, /Session not found|No such session/iu);
        assert.deepEqual(waiting, []);
      }),
    ));

  it("tells the cloud nothing of T3, and the machine nothing of the notes", () =>
    run(
      Effect.gen(function* () {
        const { cloud, mac, space, t3, token } = yield* world;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        // A life with everything in it: a start, an error with T3's own words, a hold, a send.
        yield* note(cloud.url, space.device, "page-0001");
        t3.write((state) => Object.assign(state, { failNext: "error" }));
        yield* mac.live();
        yield* note(cloud.url, space.device, "page-0001", "note-0002");
        yield* mac.live();
        settle(t3);
        yield* mac.live();
        assert.deepEqual(wakes(t3), [2]);

        const signIn = yield* fs.readFileString(path.join(mac.dataDir, "t3-oauth.json"));

        const secrets = [...Str.matchAll(/"(?:access_token|client_id)":\s*"([^"]+)"/gu)(signIn)];

        const local = [
          ...Arr.map(secrets, ([, value = ""]) => value),
          ...Arr.map(threads(t3), ({ threadId }) => threadId),
          ...t3.namespaces(),
          "proj-locus",
          "synthetic).",
          new URL(t3.url).host,
          path.dirname(mac.dataDir),
        ];

        const carried = cloud.carried();
        const stored = cloud.dump();

        assert.ok(secrets.length >= 2 && cloud.exchanges.length > 5);
        assert.deepEqual(
          Arr.filter(local, (value) => Str.includes(value)(carried) || Str.includes(value)(stored)),
          [],
        );

        const answers = Arr.join(
          Arr.map(cloud.exchanges, ({ answer }) => answer),
          "\n",
        );

        assert.doesNotMatch(answers, /mnl_|image|prompt|clientId|pk_page/u);
        assert.ok(!Str.includes(token.token)(stored), "the cloud keeps a digest of the token");

        const names = yield* fs.readDirectory(mac.dataDir);

        const modes = yield* Effect.forEach(
          ["cloud-token", "t3-oauth.json"],
          (name) => Effect.map(fs.stat(path.join(mac.dataDir, name)), ({ mode }) => mode & 0o777),
          { concurrency: 1 },
        );

        const database = yield* fs.readFileString(path.join(mac.dataDir, "connector.sqlite"));

        assert.deepEqual(modes, [0o600, 0o600]);
        assert.ok(!Str.includes("mnl_")(database), "no token in the ledger");
        assert.ok(!Arr.some(names, (name) => /png|blob/u.test(name)));
      }),
    ));

  it("leaves a note alone while the machine is off, for the tablet and for any agent", () =>
    run(
      Effect.gen(function* () {
        const { cloud, space } = yield* world;
        const { id } = yield* note(cloud.url, space.device, "page-0001");
        const before = yield* shown(cloud.url, space.device, id);
        const agent = yield* mcpClient(cloud.url, space.agent);
        const listed = yield* Effect.promise(() => agent.callTool({ name: "manual_list" }));
        const device = yield* deviceGet(cloud.url, space.device, "/projects");

        assert.deepEqual(before, ["queued", null]);
        assert.notEqual(listed.isError, true);
        assert.equal(device.status, 200);
      }),
    ));
});
