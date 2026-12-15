import { Effect, Redacted } from "effect";

import { Ledger } from "./ledger.ts";
import { Settings } from "./settings.ts";
import { hasProjects, sameSpace, Space, spaceOf, TokenFile } from "./space.ts";

/**
 * Binds this data directory to the token's space, for good. With a new token for the same space it
 * only replaces the token: the threads it knows stay.
 *
 * The space has the first word. Until it accepted the token and has the configured projects, nothing
 * that worked is replaced and the directory belongs to nobody. If its answer was lost, the same
 * command asks for the same again.
 */
export const link = Effect.fn("link")(function* (input: Redacted.Redacted) {
  const settings = yield* Settings;
  const tokens = yield* TokenFile;
  const ledger = yield* Ledger;
  const space = yield* Space;

  const text = yield* tokens.decoded(Redacted.value(input));
  const token = Redacted.make(text);

  const name = spaceOf(token);
  const wanted = yield* ledger.linking(name);
  const claimed = yield* space.claim(wanted, token);

  yield* sameSpace(claimed, name);
  yield* hasProjects(claimed, settings);
  yield* ledger.linked(name, wanted);
  yield* tokens.save(token);

  return name;
});
