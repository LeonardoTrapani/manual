// What the dispatcher works on, apart from a host: the queue of wake-ups, and whoever must agree
// before one is written. In a Manual with its own host both are the store. In a connector
// (apps/connector) the queue is a local ledger of a space's queue in the cloud, and the cloud must
// agree to every write.

import { Context, Effect, Layer } from "effect";

import { Repository, type DeliveryRow, type Store } from "./store.ts";

export type WakeQueuePort = Pick<
  Store,
  | "project"
  | "getSessionRow"
  | "unreadCount"
  | "dueDeliveries"
  | "setDelivery"
  | "markSent"
  | "recordAgentState"
  | "recoverRefusal"
  | "recoverSession"
  | "sessionDeliveryIds"
>;

export class WakeQueue extends Context.Service<WakeQueue, WakeQueuePort>()(
  "manual/core/wakeQueue",
  {
    /** This Manual's own queue. */
    make: Effect.map(Repository, (store): WakeQueuePort => store),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}

interface Permit {
  /**
   * Asked right before every write to the host. False: the write must not happen now, and the
   * delivery waits without using up an attempt.
   */
  readonly ask: (delivery: DeliveryRow) => Effect.Effect<boolean>;
}

/** Nobody else owns the queue, unless a layer says so. */
export const WakePermit = Context.Reference<Permit>("manual/core/wakeQueue/WakePermit", {
  defaultValue: () => ({ ask: () => Effect.succeed(true) }),
});
