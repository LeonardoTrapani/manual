// Rewrites a workspace backup ZIP for restore tests: entries swapped, the manifest made to match.

import { Effect, Schema } from "effect";

import { canonicalJson, sha256 } from "../../src/core/ids.ts";
import { streamZip, type ZipWriteEntry } from "../../src/files/zip.ts";
import { readZipIndependent } from "./zipRead.ts";

const Manifest = Schema.Struct({
  format: Schema.String,
  version: Schema.Int,
  createdAt: Schema.String,
  counts: Schema.Record(Schema.String, Schema.Unknown),
  entries: Schema.Array(
    Schema.Struct({ path: Schema.String, sha256: Schema.String, bytes: Schema.Int }),
  ),
});

/** Rebuilds a backup ZIP with `replace` entries swapped and `manifest.json` updated to match. */
export const rewriteBackup = (
  zip: Uint8Array,
  replace: Readonly<Record<string, Uint8Array>>,
  countPatch: Readonly<Record<string, number>> = {},
) =>
  Effect.gen(function* () {
    const decoded = readZipIndependent(zip);
    const manifestBytes = decoded.get("manifest.json")?.bytes ?? new Uint8Array();
    const manifestText = new TextDecoder().decode(manifestBytes);

    const manifest = yield* Schema.decodeEffect(Schema.fromJsonString(Manifest))(manifestText);

    const nextEntries: Array<ZipWriteEntry> = [];
    const manifestEntries: Array<{ path: string; sha256: string; bytes: number }> = [];

    for (const [path, entry] of decoded) {
      if (path === "manifest.json") continue;

      const bytes = replace[path] ?? entry.bytes;

      nextEntries.push({ path, bytes });
      manifestEntries.push({ path, sha256: sha256(bytes), bytes: bytes.byteLength });
    }

    const updatedManifest = new TextEncoder().encode(
      canonicalJson({
        ...manifest,
        counts: { ...manifest.counts, ...countPatch },
        entries: manifestEntries,
      }),
    );

    const allEntries: ReadonlyArray<ZipWriteEntry> = [
      { path: "manifest.json", bytes: updatedManifest },
      ...nextEntries,
    ];

    const stream = streamZip(
      new ReadableStream<ZipWriteEntry>({
        start: (controller) => {
          for (const item of allEntries) controller.enqueue(item);
          controller.close();
        },
      }),
    );

    return yield* Effect.promise(() => new Response(stream).bytes());
  });
