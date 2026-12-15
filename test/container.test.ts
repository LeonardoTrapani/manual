import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { AlchemyContext, Stage } from "alchemy";
import { ConfigProvider, Effect, FileSystem, Layer, Option, Result, Schema, Stream } from "effect";
import * as Arr from "effect/Array";
import { ChildProcess } from "effect/process";
import stack from "../alchemy.run.ts";
import { resolveConfig } from "../src/config.ts";
import { CONTAINER, containerConfig, requireIsolation } from "../src/container.ts";

const path = (name: string) => fileURLToPath(new URL(`../${name}`, import.meta.url));

const EXAMPLE = path("deploy/config.example.json");

const example = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(EXAMPLE);

  const raw = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(text);

  return resolveConfig(raw);
});

const refusal = <A>(result: Result.Result<A, { readonly message: string }>) =>
  Option.match(Result.getFailure(result), {
    onNone: () => "accepted",
    onSome: (failure) => failure.message,
  });

describe("the container's bind", () => {
  it("widens only the bind of a config that fits the image; config.json stays loopback-only", () =>
    Effect.gen(function* () {
      const config = yield* example;
      const served = yield* Effect.fromResult(containerConfig(config));

      assert.deepEqual(config.agentHost, { kind: "none" });
      assert.deepEqual(served, { ...config, host: "0.0.0.0" });
      assert.match(refusal(containerConfig({ ...config, port: 9000 })), /port must be 8787/u);
      assert.match(refusal(containerConfig({ ...config, dataDir: "/tmp/x" })), /dataDir must be/u);
      assert.throws(() => resolveConfig({ host: "0.0.0.0", dataDir: "/data" }), /loopback/u);
    }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise));

  it("needs a container with a network of its own", () => {
    const isolated = { dockerMarker: true, dockerBridge: false, addresses: ["172.18.0.2"] };

    assert.equal(refusal(requireIsolation(isolated)), "accepted");
    assert.match(refusal(requireIsolation({ ...isolated, dockerMarker: false })), /manual serve/u);

    const hosts = [
      { ...isolated, dockerBridge: true },
      { ...isolated, addresses: ["203.0.113.7"] },
      { ...isolated, addresses: ["172.18.0.2", "100.64.0.1"] },
    ];

    assert.deepEqual(
      Arr.map(hosts, (host) => /--network host/u.test(refusal(requireIsolation(host)))),
      [true, true, true],
    );
  });

  it("serve-container refuses to run here, whatever the config says", () =>
    Effect.gen(function* () {
      const child = yield* ChildProcess.make(
        process.execPath,
        [path("src/cli.ts"), "serve-container", "--config", EXAMPLE],
        { forceKillAfter: "5 seconds" },
      );

      const output = yield* child.all.pipe(Stream.decodeText, Stream.mkString);
      const exitCode = yield* child.exitCode;

      assert.equal(exitCode, 1);
      assert.match(output, /^serve-container only runs in Manual's container/u);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise));
});

const Server = Schema.Struct({
  ports: Schema.Array(Schema.Struct({ external: Schema.String, internal: Schema.Finite })),
  volumes: Schema.Array(
    Schema.Struct({ containerPath: Schema.String, readOnly: Schema.optionalKey(Schema.Boolean) }),
  ),
  readOnlyRootFilesystem: Schema.Literal(true),
  noNewPrivileges: Schema.Literal(true),
  capDrop: Schema.Array(Schema.String),
  networkMode: Schema.optionalKey(Schema.Never),
  start: Schema.Literal(true),
});

/** What Alchemy's CLI provides to a stack. Nothing is written there: no state is read or saved. */
const platform = Layer.mergeAll(
  NodeServices.layer,
  Layer.succeed(Stage, "test"),
  Layer.succeed(AlchemyContext, { dotAlchemy: "/nonexistent", dev: false, adopt: false }),
);

/** Evaluates the stack's program: it declares resources and never runs Docker. */
const declared = (configFile: string) =>
  stack.pipe(
    Effect.map((compiled) => compiled.resources),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        DOCKER_BIN: "/nonexistent/docker",
        MANUAL_VPS_CONFIG: configFile,
      }),
    ),
  );

describe("the VPS stack", () => {
  it("publishes on loopback only, confines the container and protects the data volume", () =>
    Effect.gen(function* () {
      const resources = yield* declared(EXAMPLE);
      const server = yield* Schema.decodeUnknownEffect(Server)(resources["Server"]?.Props);

      assert.deepEqual(server.ports, [{ external: "127.0.0.1:8787", internal: CONTAINER.port }]);
      assert.deepEqual(server.capDrop, ["ALL"]);
      assert.deepEqual(server.volumes, [
        { containerPath: CONTAINER.dataDir },
        { containerPath: CONTAINER.configFile, readOnly: true },
      ]);
      assert.equal(resources["Data"]?.RemovalPolicy, "protect");
    }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise));

  it("stops before declaring anything when the config is missing or does not fit", () =>
    Effect.gen(function* () {
      const missing = yield* Effect.flip(declared("/nonexistent/config.json"));
      const unfit = yield* Effect.flip(declared(path("package.json")));

      assert.match(missing.message, /copy deploy\/config\.example\.json/u);
      assert.match(unfit.message, /dataDir must be \/data/u);
    }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise));
});
