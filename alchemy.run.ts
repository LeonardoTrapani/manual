// Manual on a VPS: one container on the VPS's own Docker, described with Alchemy. Run it on that
// machine (README, "VPS"). Nothing is published beyond the VPS's loopback: HTTPS for the Nomad and
// for MCP clients comes from Tailscale Serve, or from a proxy on a private address.
//
// - The database is a Docker volume with a fixed name. An update replaces the container and keeps
//   the volume; `protect()` makes Alchemy refuse any plan that would replace or delete it.
// - The config file holds no secret and is mounted read-only. Its digest is a container label, so
//   editing it replaces the container on the next deploy.
// - Alchemy's own state stays in .alchemy/ on the VPS, outside git and the image.

import * as Docker from "@alchemy.run/docker";
import * as Alchemy from "alchemy";
import { Config, ConfigProvider, Effect, FileSystem, Path, Schema } from "effect";

import { CONFINEMENT, LOOPBACK_BRIDGE, TMP } from "./deploy/runtime.ts";
import { resolveConfig } from "./src/config.ts";
import { CONTAINER, containerConfig } from "./src/container.ts";
import { sha256 } from "./src/core/ids.ts";

const HOST_PORT = 8787;

const ROOT = import.meta.dirname;

const invalid = (message: string, cause: unknown) =>
  new Config.ConfigError(new ConfigProvider.SourceError({ message, cause }));

/** The config file on the VPS, checked as the container will read it, before anything is created. */
const configFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const file = yield* Config.String("MANUAL_VPS_CONFIG").pipe(
    Config.withDefault("deploy/config.json"),
    Effect.map((name) => path.resolve(ROOT, name)),
  );

  const text = yield* fs
    .readFileString(file)
    .pipe(
      Effect.mapError((cause) =>
        invalid(`Cannot read ${file}: copy deploy/config.example.json there and edit it`, cause),
      ),
    );

  yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(text).pipe(
    Effect.flatMap((raw) =>
      Effect.try({
        try: () => resolveConfig(raw),
        catch: (cause) => invalid(String(cause), cause),
      }),
    ),
    Effect.flatMap((config) => Effect.fromResult(containerConfig(config))),
    Effect.mapError((cause) => invalid(`${file}: ${cause.message}`, cause)),
  );

  return { file, digest: sha256(text) };
});

export default Alchemy.Stack(
  "Manual",
  { providers: Docker.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const config = yield* configFile;
    const image = yield* Docker.Image("Image", { name: "manual", build: { context: ROOT } });

    const network = yield* Docker.Network("Network", {
      name: "manual",
      driverOpts: LOOPBACK_BRIDGE,
    });

    const data = yield* Docker.Volume("Data", { name: "manual-data" }).pipe(
      Alchemy.RemovalPolicy.protect(),
    );

    const server = yield* Docker.Container("Server", {
      ...CONFINEMENT,
      name: "manual",
      image,
      capDrop: [...CONFINEMENT.capDrop],
      tmpfs: [TMP],
      labels: { "manual.config-sha256": config.digest },
      networks: [{ name: network.name }],
      ports: [{ external: `127.0.0.1:${HOST_PORT}`, internal: CONTAINER.port }],
      volumes: [
        { hostPath: data.name, containerPath: CONTAINER.dataDir },
        { hostPath: config.file, containerPath: CONTAINER.configFile, readOnly: true },
      ],
      restart: "unless-stopped",
      stopTimeout: "30 seconds",
      start: true,
    });

    return { container: server.name, url: `http://127.0.0.1:${HOST_PORT}` };
  }),
);
