// One running connector per data directory. The space would refuse the older of two, but they would
// take turns replacing each other under a service manager; this says it plainly, at the second start.

import { DatabaseSync } from "node:sqlite";
import { Effect, Path } from "effect";

import { ConnectorRefusal } from "./errors.ts";
import { Settings } from "./settings.ts";

/** SQLite's own file lock, which the system releases when the process ends, however it ends. */
const locked = (file: string) =>
  Effect.try({
    try: () => {
      const lock = new DatabaseSync(file);

      try {
        lock.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
      } catch (cause) {
        lock.close();
        throw cause;
      }

      return lock;
    },
    catch: (cause) =>
      ConnectorRefusal.make({ message: "Another connector runs on this data directory", cause }),
  });

/** Holds the lock until the scope closes. */
export const onlyOne = Effect.gen(function* () {
  const path = yield* Path.Path;
  const { dataDir } = yield* Settings;

  yield* Effect.acquireRelease(locked(path.join(dataDir, "connector.lock")), (lock) =>
    Effect.sync(() => lock.close()),
  );
});
