// A Manual Cloud on this machine, without workerd: the real gateway and the real spaces, each on its
// own in-memory SQLite, behind Node's HTTP on 127.0.0.1. It keeps what the connector routes carried,
// and spoils chosen answers as a network does.

import { type AuthGateway, AuthService } from "@manual/cloud/src/gateway/betterAuth.ts";
import { Gateway } from "@manual/cloud/src/gateway/gateway.ts";
import { Spaces } from "@manual/cloud/src/gateway/spaces.ts";
import { SpaceHost } from "@manual/cloud/src/space/host.ts";
import { newSpaceId, type SpaceId } from "@manual/cloud/src/spaceId.ts";
import { OPERATOR_TOKEN } from "@manual/cloud/test/fixtures/stack.ts";
import { Clock, ConfigProvider, Effect, Layer, ManagedRuntime, Option, Predicate } from "effect";
import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { ManualApi } from "manual/src/api/handler.ts";
import { AppError, toAppError } from "manual/src/core/errors.ts";
import { sha256 } from "manual/src/core/ids.ts";
import { NodeRequests, nodeServer } from "manual/src/http.ts";
import { CONNECTOR_PATH } from "manual/src/protocol/connector.ts";
import { durableObjectStorage } from "manual/test/fixtures/memory.ts";
import { memoryAlarm, memoryBucket } from "manual/test/fixtures/r2.ts";

/** What happens to the next connector request whose `METHOD path` matches. */
export interface Fault {
  readonly on: RegExp;
  /**
   * "lost": applied, and the answer never arrives. "down": not applied. `first`: something else
   * happens right before it is applied. Else: another answer.
   */
  readonly how:
    | "lost"
    | "down"
    | { readonly first: Effect.Effect<void> }
    | ((answer: string) => string);
}

/** One connector request, with everything it carried in either direction. */
export interface Exchange {
  readonly request: string;
  readonly headers: string;
  readonly body: string;
  readonly status: number;
  readonly answer: string;
}

const unavailable = () =>
  Response.json({ error: { code: "x", message: "synthetic" } }, { status: 503 });

const textOf = (message: Request | Response) =>
  Effect.tryPromise({ try: () => message.clone().text(), catch: toAppError });

const makeSpace = (clock: Clock.Clock) => {
  const storage = durableObjectStorage();

  const ports = {
    storage,
    alarm: memoryAlarm(),
    bucket: memoryBucket().binding,
    render: () => Promise.reject(new Error("no renderer here")),
  };

  // A runtime each, as Durable Objects have: two spaces share no service.
  const runtime = ManagedRuntime.make(
    SpaceHost.layer(ports).pipe(Layer.provideMerge(Layer.succeed(Clock.Clock, clock))),
  );

  return { storage, runtime };
};

type LocalSpace = ReturnType<typeof makeSpace>;

/** Every value the space has stored, as text. */
const stored = ({ storage }: LocalSpace) => {
  const tables = storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray();

  return Arr.join(
    Arr.flatMap(tables, ({ name }) =>
      Arr.flatMap(storage.sql.exec(`SELECT * FROM ${String(name)}`).toArray(), (row) =>
        Arr.map(Rec.values(row), String),
      ),
    ),
    "\n",
  );
};

const missing = new AppError({ status: 404, code: "space_not_found", message: "No such space" });

const localSpaces = (clock: Clock.Clock) =>
  Effect.gen(function* () {
    const spaces = new Map<SpaceId, LocalSpace>();

    yield* Effect.addFinalizer(() =>
      Effect.forEach(spaces.values(), ({ runtime }) => runtime.disposeEffect, {
        concurrency: 1,
        discard: true,
      }),
    );

    const inside = <A, E>(
      id: SpaceId,
      use: (host: (typeof SpaceHost)["Service"]) => Effect.Effect<A, E>,
    ) =>
      Option.match(Option.fromUndefinedOr(spaces.get(id)), {
        onNone: () => Effect.fail(missing),
        onSome: ({ runtime }) =>
          Effect.tryPromise({
            try: () => runtime.runPromise(Effect.flatMap(SpaceHost, use)),
            catch: toAppError,
          }),
      });

    const unsupported = Effect.fail(
      new AppError({ status: 501, code: "unsupported", message: "Not used in connector fixture" }),
    );

    const layer = Layer.succeed(Spaces, {
      fetch: (id, request) => inside(id, (host) => host.fetch(request)),
      list: Effect.succeed([]),
      create: (settings) =>
        Effect.gen(function* () {
          const id = newSpaceId();

          spaces.set(id, makeSpace(clock));
          yield* inside(id, (host) => host.configure(id, settings));

          return id;
        }),
      replaceSettings: (id, settings) =>
        Effect.as(
          inside(id, (host) => host.configure(id, settings)),
          true,
        ),
      reserve: () => unsupported,
      removeFromRegistry: () => unsupported,
      ensureProvisioned: () => unsupported,
      isProvisioned: (id) => inside(id, (host) => host.isProvisioned),
      ensureOAuthGrant: (id, input) => inside(id, (host) => host.ensureOAuthGrant(input)),
      createPairingCode: (id) => inside(id, (host) => host.createPairingCode),
      createAgentToken: (id, name) => inside(id, (host) => host.createAgentToken(name)),
      createConnectorToken: (id, name) => inside(id, (host) => host.createConnectorToken(name)),
      listCredentials: (id) => inside(id, (host) => host.listCredentials),
      revokeCredential: (id, credential) => inside(id, (host) => host.revokeCredential(credential)),
      destroy: (id) =>
        Effect.gen(function* () {
          yield* inside(id, (host) => host.destroy(id));

          return spaces.delete(id);
        }),
    });

    return { layer, dump: () => Arr.join(Arr.map([...spaces.values()], stored), "\n") };
  });

/** Serves the cloud until the scope closes. */
export const localCloud = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const exchanges: Array<Exchange> = [];
  const faults = new Set<Fault>();
  const spaces = yield* localSpaces(clock);

  const gateway = yield* Layer.build(
    Gateway.layer.pipe(
      Layer.provide(spaces.layer),
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            MANUAL_OPERATOR_TOKEN_SHA256: sha256(OPERATOR_TOKEN),
            MANUAL_PUBLIC_URL: "https://cloud.example",
          }),
        ),
      ),
    ),
  ).pipe(Effect.flatMap((context) => Effect.provide(Gateway, context)));

  const spoiled = (request: string) => {
    const fault = Arr.findFirst([...faults], ({ on }) => on.test(request));

    if (Option.isSome(fault)) faults.delete(fault.value);

    return Option.map(fault, ({ how }) => how);
  };

  const noAuth: AuthGateway = {
    handleAuth: () => Effect.succeed(new Response(null, { status: 404 })),
    getSession: () => Effect.succeedNone,
    startGoogleSignIn: () => Effect.succeed(new Response(null, { status: 404 })),
    signOut: () => Effect.succeed(new Response(null, { status: 404 })),
    verifyOAuthQuery: () => Effect.succeed(false),
    lookupOAuthClient: () => Effect.succeedNone,
    submitConsent: () => Effect.succeed({ redirectUrl: "/", grant: Option.none() }),
    verifyMcpRequest: () =>
      Effect.succeed({ kind: "challenge", response: new Response(null, { status: 401 }) }),
    lookupUserSpace: () => Effect.succeedNone,
    ensureUserSpace: () => Effect.succeed({ kind: "full", limit: 0 }),
    listUserGrants: () => Effect.succeed([]),
    revokeUserGrant: () => Effect.succeedNone,
    revokeGrantBySpace: () => Effect.succeed(false),
    deleteUserForSpace: () => Effect.succeed(false),
    deleteUserById: () => Effect.void,
  };

  const handleGateway = (request: Request) =>
    gateway.handle(request).pipe(Effect.provideService(AuthService, noAuth));

  const carried = Effect.fnUntraced(function* (incoming: Request) {
    const { pathname, search } = new URL(incoming.url);
    const request = `${incoming.method} ${pathname}${search}`;
    const how = Option.getOrUndefined(spoiled(request));
    const body = yield* textOf(incoming);

    if (Predicate.hasProperty(how, "first")) yield* how.first;

    const real = how === "down" ? unavailable() : yield* handleGateway(incoming);
    const answer = yield* textOf(real);

    exchanges.push({
      request,
      headers: Arr.join(Arr.flatten([...incoming.headers]), " "),
      body,
      status: real.status,
      answer,
    });

    if (how === "lost") return unavailable();

    return Predicate.isFunction(how) ? new Response(how(answer), { status: real.status }) : real;
  });

  const handle = (incoming: Request) => {
    const { pathname, search } = new URL(incoming.url);
    const here = new Request(`http://127.0.0.1${pathname}${search}`, incoming);

    return Str.startsWith(CONNECTOR_PATH)(pathname)
      ? Effect.orDie(carried(here))
      : handleGateway(here);
  };

  const { listener } = yield* Layer.build(
    NodeRequests.layer.pipe(
      Layer.provide(
        Layer.succeed(ManualApi, {
          handle,
          handleMcpForAgent: (incoming) => handle(incoming),
        }),
      ),
    ),
  ).pipe(Effect.flatMap((context) => Effect.provide(NodeRequests, context)));

  const server = nodeServer(listener);

  const url = yield* Effect.acquireRelease(
    Effect.callback<string>((resume) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();

        resume(
          Effect.succeed(
            `http://127.0.0.1:${address === null || Str.isString(address) ? 0 : address.port}`,
          ),
        );
      });
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  );

  return {
    url,
    /** Every connector request so far. */
    exchanges,
    /** All they carried, in both directions, as text. */
    carried: () =>
      Arr.join(
        Arr.flatMap(exchanges, (exchange) => Arr.map(Rec.values(exchange), String)),
        "\n",
      ),
    /** Spoils the next matching request, once. */
    spoil: (on: RegExp, how: Fault["how"]) => {
      faults.add({ on, how });
    },
    /** Whether every fault has happened. */
    spoiled: () => faults.size === 0,
    /** Everything the spaces keep, as text. */
    dump: spaces.dump,
  };
});

export type LocalCloud = Effect.Success<typeof localCloud>;
