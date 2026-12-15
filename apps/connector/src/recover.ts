// `connector recover`: settles, with an operator's word, a session whose thread is in doubt: a launch
// that could not be confirmed, or a session another installation may have started. The decision is
// checked against T3 and applied to this ledger first, then told to the space, which wakes it again.

import { Effect, Option } from "effect";
import * as Arr from "effect/Array";
import { recoverSession, agentHostFor } from "manual/src/t3/host.ts";

import { ConnectorRefusal } from "./errors.ts";
import { Ledger } from "./ledger.ts";
import { Settings } from "./settings.ts";
import { Space } from "./space.ts";

const refuse = (message: string) => ConnectorRefusal.make({ message });

/**
 * `threadId`: bind the session to that T3 thread, which must be in the mapped project and carry the
 * marker of one of the session's wake-ups. None: the operator checked T3, archived threads included,
 * and there is no such thread, so a new one may be launched.
 */
export const recover = Effect.fn("recover")(function* (
  sessionId: string,
  threadId: Option.Option<string>,
) {
  const settings = yield* Settings;
  const ledger = yield* Ledger;
  const space = yield* Space;

  yield* ledger.verified;

  const session = yield* space.session(sessionId);

  if (!Arr.some(settings.projects, (project) => project.key === session.projectKey)) {
    return yield* refuse(`Project ${session.projectKey} is not mapped on this machine`);
  }

  if (!session.launchBlocked) {
    return yield* refuse(
      `Session ${sessionId} has nothing to recover. If \`connector status\` still shows it, let the connector run once and look again`,
    );
  }

  yield* ledger.adopt(session);

  const local = Option.fromUndefinedOr(ledger.queue.getSessionRow(sessionId));

  // A recover whose last step, telling the space, did not get through: only that step is missing.
  const settled = Option.exists(
    local,
    (row) => row.launch_blocked === 0 && row.thread_id === Option.getOrNull(threadId),
  );

  if (!settled) {
    const queue = { ...ledger.queue, sessionDeliveryIds: () => [...session.deliveries] };

    yield* recoverSession(queue, agentHostFor(settings.t3), { sessionId, threadId });
  }

  yield* ledger.own(sessionId);

  return yield* space.recover(sessionId, Option.isSome(threadId));
});
