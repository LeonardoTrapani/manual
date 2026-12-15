import { Effect, Layer, Option } from "effect";
import { ManualConfig } from "manual/src/core/config.ts";
import { Repository } from "manual/src/core/store.ts";
import { nodeDatabaseLayer } from "manual/src/db.ts";

import { Connector } from "./connector.ts";
import { Ledger } from "./ledger.ts";
import { Settings } from "./settings.ts";
import { Space, TokenFile } from "./space.ts";

const DatabaseLayer = Layer.unwrap(
  Effect.map(Settings, ({ dataDir }) => nodeDatabaseLayer(dataDir, "connector.sqlite")),
);

/** What the store asks of a configuration. The connector serves nobody, so it has no address. */
const ConfigLayer = Layer.unwrap(
  Effect.map(Settings, ({ projects }) =>
    Layer.succeed(ManualConfig, { publicBaseUrl: Option.none(), projects }),
  ),
);

/** The local state: enough for `status` and `rebind`, without any network. */
export const LedgerLayer = Ledger.layer.pipe(
  Layer.provide(Repository.layer),
  Layer.provide(Layer.merge(DatabaseLayer, ConfigLayer)),
);

/** The space's client over the local state: `link`, `recover`. */
export const SpaceLayer = Space.layer.pipe(
  Layer.provideMerge(TokenFile.layer),
  Layer.provideMerge(LedgerLayer),
);

export const ConnectorLayer = Connector.layer.pipe(Layer.provideMerge(SpaceLayer));
