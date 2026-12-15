import { Context, Effect } from "effect";
import type { AppConfig } from "./config.ts";
import type { Dispatcher } from "./dispatcher.ts";
import { toAppError, type AppError } from "./errors.ts";
import type { Store } from "./store.ts";

export class ConfigService extends Context.Service<ConfigService, AppConfig>()("manual/Config") {}

export class StoreService extends Context.Service<StoreService, Store>()("manual/Store") {}

export class DispatcherService extends Context.Service<DispatcherService, Dispatcher>()(
  "manual/Dispatcher",
) {}

/** Lifts a synchronous store call (which throws AppError) into a typed Effect. */
export const attempt = <A>(fn: () => A): Effect.Effect<A, AppError> =>
  Effect.try({ try: fn, catch: toAppError });
