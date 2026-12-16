// Test-only Worker for plain workerd: one space, the exact production SpaceHost, with nothing
// injected for webhooks. They leave through workerd's own `fetch`, and the config of workerd.ts
// sends them to the test's receiver.

import { Effect, ManagedRuntime } from "effect";
import { jsonText } from "manual/src/core/json.ts";
import { ProjectKey } from "manual/src/protocol/device.ts";
import { memoryBucket } from "manual/test/fixtures/r2.ts";

import { SpaceHost } from "../../src/space/host.ts";
import { SpaceId } from "../../src/spaceId.ts";

interface Bindings {
  readonly SPACE: DurableObjectNamespace;
  readonly EVENT_ORIGIN: string;
}

const settings = {
  label: "Workerd",
  projects: [{ key: ProjectKey.make("locus"), label: "Locus" }],
};

/** What the operator does for a new space, and the two secrets it hands out. */
const provision = Effect.gen(function* () {
  const host = yield* SpaceHost;

  yield* host.configure(SpaceId.make("7K2M9Q"), settings);

  const { code } = yield* host.createPairingCode;
  const { token } = yield* host.createAgentToken("workerd");
  const body = yield* jsonText({ code, token });

  return new Response(body);
});

export class WorkerdSpace {
  readonly #runtime;

  constructor({ storage }: DurableObjectState, { EVENT_ORIGIN }: Bindings) {
    this.#runtime = ManagedRuntime.make(
      SpaceHost.layer({
        storage,
        alarm: storage,
        bucket: memoryBucket().binding,
        render: () => Promise.reject(new Error("Nothing is drawn here")),
        eventOrigins: new Set([EVENT_ORIGIN]),
      }),
    );
  }

  fetch(request: Request) {
    return this.#runtime.runPromise(
      new URL(request.url).pathname === "/provision"
        ? provision
        : Effect.flatMap(SpaceHost, (host) => host.fetch(request)),
    );
  }

  alarm() {
    return this.#runtime.runPromise(Effect.flatMap(SpaceHost, (host) => host.alarm));
  }
}

export default {
  fetch: (request: Request, { SPACE }: Bindings) =>
    SPACE.get(SPACE.idFromName("space")).fetch(request),
};
