// One of several processes that start Manual's setup on the same data directory at the same moment.

import { Effect, Layer, Option } from "effect";

import { ManualConfig } from "../../src/core/config.ts";
import { Repository } from "../../src/core/store.ts";
import { nodeDatabaseLayer } from "../../src/db.ts";
import { SetupEnvironment, SetupTools } from "../../src/onboarding/mcp.ts";

const [dataDir = "", startAt = "0"] = process.argv.slice(2);

const starting = SetupTools.layer.pipe(
  Layer.provide(Repository.layer),
  Layer.provide(nodeDatabaseLayer(dataDir)),
  Layer.provide(
    SetupEnvironment.localLayer({ publicBaseUrl: Option.none(), pluginUrl: Option.none() }),
  ),
  Layer.provide(
    Layer.succeed(ManualConfig, {
      publicBaseUrl: Option.none(),
      projects: [{ key: "notes", label: "Notes", hostProject: Option.none() }],
    }),
  ),
);

const wait = Math.max(0, Number(startAt) - performance.timeOrigin - performance.now());

await Effect.sleep(wait).pipe(
  Effect.andThen(Layer.build(starting)),
  Effect.scoped,
  Effect.runPromise,
);
