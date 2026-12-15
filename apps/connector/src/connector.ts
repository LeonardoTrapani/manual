// The connector: a loop that reads the space's queue, has the dispatcher wake threads for it, and
// reports how each wake-up ended. It starts every conversation itself, over HTTPS, so nothing on this
// machine listens; T3 is only ever reached from here.
//
// No step trusts the one before to have been heard. The queue is read again in full every time, a
// write is asked for right before it is made, and a wake-up that ended here is reported until the
// space stops listing it. So a crash, a lost answer or a day offline only delays.

import { Context, Duration, Effect, Layer, Option, Predicate, Ref, Schedule } from "effect";
import * as Arr from "effect/Array";
import { Dispatcher, DispatchSettings } from "manual/src/core/dispatcher.ts";
import { WakeQueue } from "manual/src/core/wakeQueue.ts";
import type { QueuedWake } from "manual/src/protocol/connector.ts";
import { agentHostFor, agentHostLayer } from "manual/src/t3/host.ts";

import { ConnectorRefusal, type SpaceRefusal } from "./errors.ts";
import { Ledger } from "./ledger.ts";
import { isFinal, Permits } from "./permits.ts";
import { Settings } from "./settings.ts";
import { hasProjects, sameSpace, Space, spaceOf, TokenFile } from "./space.ts";

const ONE = { concurrency: 1 } as const;

/** How long a start waits for the space, before it leaves the next try to the service manager. */
const START_PATIENCE = Duration.days(1);

const QueueLayer = Layer.unwrap(Effect.map(Ledger, ({ queue }) => Layer.succeed(WakeQueue, queue)));

const idsOf = (wakes: ReadonlyArray<QueuedWake>) => Arr.map(wakes, ({ id }) => id);

const DispatchLayer = Layer.unwrap(
  Effect.map(Settings, ({ intervalMs, t3 }) =>
    Dispatcher.overQueue.pipe(
      Layer.provide(
        Layer.succeed(DispatchSettings, {
          intervalMs,
          // One host write is initialize + tools/list + the call, each bounded by timeoutMs.
          staleDispatchMs: 3 * t3.timeoutMs + 30_000,
          // T3 switched off is no different from this machine switched off.
          outlastsOutages: true,
        }),
      ),
      Layer.provide(agentHostLayer(agentHostFor(t3))),
    ),
  ),
).pipe(Layer.provide(Layer.merge(QueueLayer, Permits.wakePermitLayer)));

export class Connector extends Context.Service<Connector>()("@manual/connector/connector", {
  make: Effect.gen(function* () {
    const settings = yield* Settings;
    const ledger = yield* Ledger;
    const space = yield* Space;
    const tokens = yield* TokenFile;
    const permits = yield* Permits;
    const dispatcher = yield* Dispatcher;

    /** Whatever an earlier process left half-written is settled in the first pass, whenever it comes. */
    const resuming = yield* Ref.make(true);

    /**
     * Starts this installation: the space checks that it is the one it knows, with all it knew, and
     * this side checks that the space and its projects are the ones it was bound to.
     */
    const connect = Effect.gen(function* () {
      const bound = yield* ledger.verified;
      const token = yield* tokens.read;

      if (spaceOf(token) !== bound.space) {
        return yield* ConnectorRefusal.make({
          message: `The token is for another space than ${bound.space}, which this data directory belongs to`,
        });
      }

      const wanted = yield* ledger.claim;
      const claimed = yield* space.claim(wanted, token);

      yield* sameSpace(claimed, bound.space);
      yield* ledger.claimed(wanted.next);
      yield* hasProjects(claimed, settings);

      return bound.space;
    }).pipe(Effect.withSpan("Connector.connect"));

    /**
     * Whether a wake-up is this machine's to work: its project is mapped, or was when the wake-up was
     * taken in. The others wait for an agent to pull them.
     */
    const ours = (wake: QueuedWake) =>
      Arr.some(settings.projects, (project) => project.key === wake.projectKey)
        ? Effect.succeed(true)
        : ledger.knows(wake.id);

    const take = (wake: QueuedWake) =>
      Effect.flatMap(
        ledger.take(wake),
        Option.match({
          onNone: () => Effect.succeed(true),
          onSome: (reason) => Effect.as(Effect.logError(`ignored: ${reason}`), false),
        }),
      );

    /** A report the space can not take concerns that wake-up alone, unless it is final. */
    const kept = (wake: QueuedWake) => (refusal: SpaceRefusal) =>
      isFinal(refusal)
        ? Effect.fail(refusal)
        : Effect.logError(`report of ${wake.id} refused: ${refusal.message}`);

    const report = (wake: QueuedWake) =>
      Effect.flatMap(
        ledger.dueReport(wake.id),
        Option.match({
          onNone: () => Effect.void,
          onSome: (due) =>
            space
              .report(wake.id, due)
              .pipe(
                Effect.andThen(ledger.reported(wake.id, due)),
                Effect.catchTag("SpaceRefusal", kept(wake)),
              ),
        }),
      );

    /**
     * One round. Without the whole queue there is no pass, and only what the space just confirmed as
     * open, and the ledger could vouch for, is acted on.
     */
    const round = Effect.gen(function* () {
      const open = yield* space.queue;

      yield* ledger.release(idsOf(open));

      const asked = yield* Effect.filter(open, ours, ONE);
      const wakes = yield* Effect.filter(asked, take, ONE);

      yield* ledger.confirm(idsOf(wakes));

      const first = yield* Ref.getAndSet(resuming, false);

      yield* dispatcher.runOnce(first ? Option.some(0) : Option.none());
      yield* permits.standing;
      yield* Effect.forEach(wakes, report, { ...ONE, discard: true });
    }).pipe(Effect.withSpan("Connector.round"));

    const pace = Schedule.spaced(Duration.millis(settings.intervalMs));

    /** Offline is a normal state: said once per round, and tried again. */
    const patientRound = round.pipe(
      Effect.catchTag("SpaceUnavailable", (error) =>
        Effect.logWarning(`the space is out of reach, retrying: ${error.message}`),
      ),
    );

    const run = Effect.gen(function* () {
      const name = yield* connect.pipe(
        Effect.tapErrorTag("SpaceUnavailable", (error) =>
          Effect.logWarning(`cannot start yet, retrying: ${error.message}`),
        ),
        Effect.retry({
          schedule: pace.pipe(Schedule.upTo({ duration: START_PATIENCE })),
          while: Predicate.isTagged("SpaceUnavailable"),
        }),
      );

      yield* Effect.logInfo(`connected to space ${name}; waking threads at ${settings.t3.url}`);
      yield* patientRound;
      yield* Effect.schedule(patientRound, pace);
    }).pipe(Effect.withSpan("Connector.run"));

    return { connect, round, run };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provideMerge(DispatchLayer),
    Layer.provide(Permits.layer),
  );
}
