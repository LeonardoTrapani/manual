// A cloud, a T3 Code and machines with a connector, on one virtual clock. A machine is a directory;
// starting it builds the connector's real layers over it, as a new process would.

import { NodeServices } from "@effect/platform-node";
import {
  type Answer,
  decoded,
  deviceGet,
  operator,
  pageNote,
  provisioned,
  sendNote,
} from "@manual/cloud/test/fixtures/clients.ts";
import { Clock, Effect, FileSystem, Layer, ManagedRuntime, Path, Redacted, Schema } from "effect";
import type { Scope } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { jsonText } from "manual/src/core/json.ts";
import { loginT3 } from "manual/src/t3/auth.ts";
import { startFakeT3, type FakeT3 } from "manual/test/fixtures/fakeT3Mcp.ts";
import { pngOfSize } from "manual/test/fixtures/memory.ts";

import { Connector } from "../../src/connector.ts";
import { ConnectorLayer } from "../../src/layers.ts";
import { Ledger } from "../../src/ledger.ts";
import { link } from "../../src/link.ts";
import { recover } from "../../src/recover.ts";
import { Settings } from "../../src/settings.ts";
import { localCloud } from "./cloud.ts";

/** Longer than any backoff or recheck of the dispatcher. */
export const later = TestClock.adjust("6 minutes");

const ONE = { concurrency: 1 } as const;

export const T3_PROJECT = "proj-locus";

const Token = Schema.Struct({ id: Schema.String, token: Schema.String });

export const fakeT3 = (options: Parameters<typeof startFakeT3>[0] = {}) =>
  Effect.acquireRelease(
    Effect.promise(() => startFakeT3(options)),
    (t3) => Effect.promise(() => t3.close()),
  );

/** The operator issues the space's connector credential. */
export const issueToken = (url: string, space: string) =>
  operator(url, "POST", `/spaces/${space}/connector-tokens`, { name: "mac" }).pipe(
    Effect.flatMap((answer) => decoded(answer, Token)),
  );

export const revoke = (url: string, space: string, id: string) =>
  operator(url, "DELETE", `/spaces/${space}/credentials/${id}`);

interface Config {
  readonly cloud: string;
  readonly t3: string;
  readonly projects?: Readonly<Record<string, string>>;
}

const configText = ({ cloud, projects = { locus: T3_PROJECT }, t3 }: Config) =>
  jsonText({
    cloud: { url: cloud },
    dataDir: "data",
    projects: Arr.map(Rec.toEntries(projects), ([key, t3Project]) => ({
      key,
      label: "Locus",
      t3Project,
    })),
    agentHost: { kind: "t3", url: t3, timeoutMs: 400 },
  });

/** A directory with a configuration, as one machine has it. */
export const machine = (config: Config) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const clock = yield* Clock.Clock;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "manual-connector-" });
    const file = path.join(root, "connector.json");
    const dataDir = path.join(root, "data");

    const configure = (next: Config) =>
      Effect.flatMap(configText(next), (text) => fs.writeFileString(file, text));

    yield* configure(config);

    /** One process: the program gets the connector of this directory, stopped at its end. */
    const process = <A, E>(
      program: Effect.Effect<
        A,
        E,
        | Layer.Success<typeof ConnectorLayer>
        | Settings
        | NodeServices.NodeServices
        | HttpClient.HttpClient
      >,
    ) =>
      Effect.acquireUseRelease(
        Effect.sync(() =>
          ManagedRuntime.make(
            ConnectorLayer.pipe(
              Layer.provideMerge(Settings.layer(file)),
              Layer.provideMerge(NodeServices.layer),
              // For what a test does meanwhile, as the tablet.
              Layer.provideMerge(FetchHttpClient.layer),
              Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
            ),
          ),
        ),
        (runtime) => Effect.promise(() => runtime.runPromiseExit(program)).pipe(Effect.flatten),
        (runtime) => runtime.disposeEffect,
      );

    const rounds = (times: number) =>
      Effect.gen(function* () {
        const connector = yield* Connector;

        yield* connector.connect;
        yield* connector.round;

        yield* Effect.replicateEffect(Effect.andThen(later, connector.round), times, {
          ...ONE,
          discard: true,
        });
      });

    return {
      dataDir,
      file,
      configure,
      process,
      link: (token: string) => Redacted.make(token).pipe(link, process),
      /** `manual-connector login`, with the test as the user's browser. */
      login: (t3: FakeT3) =>
        Effect.promise(() =>
          loginT3({
            endpoint: t3.url,
            file: path.join(dataDir, "t3-oauth.json"),
            timeoutMs: 10_000,
            onAuthorizationUrl: (url) => t3.browse(url).then(() => {}),
          }),
        ),
      /** A whole life of the connector: it starts, makes its first round and `times` more, and stops. */
      live: (times = 2) => process(rounds(times)),
      waiting: process(Effect.flatMap(Ledger, (ledger) => ledger.unsettled)),
      recover: (...args: Parameters<typeof recover>) => process(recover(...args)),
      rebind: process(Effect.flatMap(Ledger, (ledger) => ledger.rebind)),
      /** A machine whose data directory is a copy of this one's now. */
      copyTo: (target: string) => fs.copy(dataDir, target, { overwrite: true }),
    };
  });

/** A cloud with a space, a T3 and a machine that is linked and signed in. */
export const world = Effect.gen(function* () {
  const cloud = yield* localCloud;
  const t3 = yield* fakeT3();
  const space = yield* provisioned(cloud.url, "Leo");
  const token = yield* issueToken(cloud.url, space.space);
  const mac = yield* machine({ cloud: cloud.url, t3: t3.url });

  yield* mac.link(token.token);
  yield* mac.login(t3);

  return { cloud, t3, space, token, mac };
});

const Sent = Schema.Struct({
  prompt: Schema.Struct({ id: Schema.String, sessionId: Schema.String }),
});

const PNG = pngOfSize(64);

/** A note on the page `page`; the first on a page starts a session. Its session's id. */
export const note = (url: string, device: string, page: string, clientId = page) => {
  const meta = pageNote(clientId);

  return sendNote(url, device, {
    meta: { ...meta, target: { ...meta.target, pageKey: `pk_${page}` } },
    image: PNG,
  }).pipe(
    Effect.flatMap((answer: Answer) => decoded(answer, Sent)),
    Effect.map(({ prompt }) => prompt),
  );
};

/** The threads T3 has, in the order they were started. */
export const threads = (t3: FakeT3) => Rec.values(t3.read().threads);

/** Every thread ends its turn, and then is as `change` leaves it. */
export const settle = (t3: FakeT3, change: Partial<ReturnType<typeof threads>[number]> = {}) => {
  t3.write((state) => {
    Arr.forEach(Rec.values(state.threads), (thread) => {
      Object.assign(thread, { status: "idle", pendingRequestCount: 0 }, change);
    });
  });
};

/** How many wake-ups each thread got. */
export const wakes = (t3: FakeT3) => Arr.map(threads(t3), ({ messages }) => messages.length);

const PromptStatus = Schema.Struct({
  prompt: Schema.Struct({ status: Schema.String, reason: Schema.NullOr(Schema.String) }),
});

/** What the tablet shows about a note. */
export const shown = (url: string, device: string, id: string) =>
  deviceGet(url, device, `/prompts/${id}`).pipe(
    Effect.flatMap((answer) => decoded(answer, PromptStatus)),
    Effect.map(({ prompt }) => [prompt.status, prompt.reason] as const),
  );

/** Runs a test on the virtual clock, then stops everything it started. */
export const run = <A, E>(
  program: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient | NodeServices.NodeServices>,
) =>
  program.pipe(
    Effect.scoped,
    Effect.provide([NodeServices.layer, FetchHttpClient.layer, TestClock.layer()]),
    Effect.runPromise,
  );
