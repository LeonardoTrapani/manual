// Test-only Worker for plain workerd: one space, the exact production SpaceHost, with nothing
// injected for webhooks. They leave through workerd's own `fetch`, and the config of workerd.ts
// sends them to the test's receiver.

import { Effect, ManagedRuntime } from "effect";
import * as Arr from "effect/Array";
import { jsonText } from "manual/src/core/json.ts";
import { compressBytes, concatBytes, crc32, utf8Bytes } from "manual/src/files/bytes.ts";
import { ProjectKey } from "manual/src/protocol/device.ts";
import { alchemyMigrations } from "manual/test/fixtures/alchemyMigrations.ts";
import { memoryBucket, testRuntime } from "manual/test/fixtures/r2.ts";

import type { RenderJob } from "../../src/renderer/contract.ts";
import { SpaceHost } from "../../src/space/host.ts";
import { SpaceId } from "../../src/spaceId.ts";

const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

const pngChunk = (type: string, data: Uint8Array) => {
  const body = concatBytes([utf8Bytes(type), data]);
  const frame = new DataView(new ArrayBuffer(8));

  frame.setUint32(0, data.byteLength);
  frame.setUint32(4, crc32(body));
  const bytes = new Uint8Array(frame.buffer);

  return concatBytes([bytes.subarray(0, 4), body, bytes.subarray(4)]);
};

/** A solid-white 8-bit grayscale PNG matching a render job's layout dimensions, without resvg. */
const blankSectionPng = (job: RenderJob) => {
  const width = job.width;
  const height = Arr.reduce(job.bands, 0, (sum, band) => sum + band.rows);
  const stride = width + 1;
  const raw = new Uint8Array(stride * height);

  raw.fill(255);

  for (let y = 0; y < height; y += 1) raw[y * stride] = 0;

  return Effect.map(
    Effect.promise(() => compressBytes(raw, "deflate")),
    (idat) => {
      const ihdr = new DataView(new ArrayBuffer(13));

      ihdr.setUint32(0, width);
      ihdr.setUint32(4, height);
      ihdr.setUint8(8, 8);
      ihdr.setUint8(9, 0);

      return concatBytes([
        PNG_SIGNATURE,
        pngChunk("IHDR", new Uint8Array(ihdr.buffer)),
        pngChunk("IDAT", idat),
        pngChunk("IEND", new Uint8Array(0)),
      ]);
    },
  );
};

interface Bindings {
  readonly SPACE: DurableObjectNamespace;
  readonly EVENT_ORIGIN: string;
  /** The space's migration files, read as Alchemy reads them (workerd.ts). */
  readonly MIGRATIONS: Parameters<typeof alchemyMigrations>[1];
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

  constructor({ storage }: DurableObjectState, { EVENT_ORIGIN, MIGRATIONS }: Bindings) {
    this.#runtime = ManagedRuntime.make(
      SpaceHost.layer({
        storage,
        migrations: alchemyMigrations(storage, MIGRATIONS),
        alarm: storage,
        bucket: memoryBucket().binding,
        runtime: testRuntime,
        render: blankSectionPng,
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
