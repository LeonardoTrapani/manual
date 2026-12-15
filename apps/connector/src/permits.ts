// The space agrees to every write to the host (src/core/wakeQueue.ts), and says how many notes are
// unread at that moment. What a "no" means depends on why: the space is out of reach and the wake-up
// waits; the session or the wake-up is not this installation's any more, and the ledger learns it; or
// this installation itself is refused, and the connector stops.

import { Context, Effect, Layer, Option, Ref } from "effect";
import * as Arr from "effect/Array";
import type { DeliveryRow } from "manual/src/core/store.ts";
import { WakePermit } from "manual/src/core/wakeQueue.ts";
import { SESSION_LAUNCH_BLOCKED, SESSION_OWNED_ELSEWHERE } from "manual/src/protocol/connector.ts";

import type { SpaceRefusal } from "./errors.ts";
import { Ledger } from "./ledger.ts";
import { Space } from "./space.ts";

/** Refusals about this installation, not about one wake-up: nothing works until a person acts. */
const FINAL: ReadonlyArray<string> = [
  "unauthorized",
  "not_found",
  "connector_superseded",
  "connector_bound_elsewhere",
];

export const isFinal = (refusal: SpaceRefusal) => Arr.contains(FINAL, refusal.code);

const IN_DOUBT: ReadonlyArray<string> = [SESSION_OWNED_ELSEWHERE, SESSION_LAUNCH_BLOCKED];

export class Permits extends Context.Service<Permits>()("@manual/connector/permits", {
  make: Effect.gen(function* () {
    const ledger = yield* Ledger;
    const space = yield* Space;
    const stop = yield* Ref.make(Option.none<SpaceRefusal>());

    const refused = (delivery: DeliveryRow, refusal: SpaceRefusal) => {
      if (isFinal(refusal)) return Ref.set(stop, Option.some(refusal));

      // The session may have a thread this ledger can not name. Its next turn ends the wake-up as
      // `delivery_unconfirmed`, for `connector recover`.
      if (Arr.contains(IN_DOUBT, refusal.code)) return ledger.block(delivery.session_id);

      // A wake-up that already ended over there is not in the next round's queue, and is let go.
      return Effect.void;
    };

    const granted = Effect.fnUntraced(function* (delivery: DeliveryRow) {
      yield* ledger.asking(delivery.id, delivery.session_id);

      const { unread } = yield* space
        .permit(delivery.id, delivery.unconfirmed === 1)
        .pipe(Effect.tapErrorTag("SpaceRefusal", (refusal) => refused(delivery, refusal)));

      yield* ledger.setUnread(delivery.session_id, unread);

      return true;
    });

    const ask = Effect.fn("Permits.ask")(function* (delivery: DeliveryRow) {
      const stopped = yield* Ref.get(stop);

      if (Option.isSome(stopped)) return false;

      return yield* granted(delivery).pipe(
        Effect.catch((error) =>
          Effect.logWarning(`delivery ${delivery.id} waits: ${error.message}`).pipe(
            Effect.as(false),
          ),
        ),
      );
    });

    /** Fails once the space refused this installation. */
    const standing = Effect.flatMap(
      Ref.get(stop),
      Option.match({ onNone: () => Effect.void, onSome: (refusal) => Effect.fail(refusal) }),
    ).pipe(Effect.withSpan("Permits.standing"));

    return { ask, standing };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);

  /** These permits, as the dispatcher asks for them. */
  static readonly wakePermitLayer = Layer.effect(
    WakePermit,
    Effect.map(this, ({ ask }) => ({ ask })),
  );
}
