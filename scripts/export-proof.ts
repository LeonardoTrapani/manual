/**
 * Re-runs the synthetic Locus scenario (test/fixtures/locusScenario.ts) against
 * a throwaway server and a local simulated T3 MCP server (synthetic data, no
 * real T3 or account), and writes the inputs and the real
 * section renders of both revisions to <outDir>, plus measurements.
 *
 *   pnpm proof <outDir>
 *
 * Nothing outside <outDir> and a temporary directory is touched. Document ids
 * are random, so the footer text (and thus the PNG bytes) differ per run; the
 * drawing and the measured positions do not.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { measureTotal, runLocusScenario } from "../test/fixtures/locusScenario.ts";
import { startHarness } from "../test/helpers.ts";
import { Option } from "effect";
import { pngInfo } from "../src/render/png.ts";

const out = process.argv[2];

if (!out) {
  console.error("Usage: pnpm proof <outDir>");
  process.exit(2);
}

const dir = resolve(out);

mkdirSync(dir, { recursive: true });

const h = await startHarness();

try {
  const r = await runLocusScenario(h);

  const files: Record<string, Uint8Array> = {
    "input-1-wireframe.png": r.wireframe,
    "input-2-lasso-arrow.png": r.arrow,
    "locus-rev1-screen.png": r.rev1Png,
    "locus-rev2-screen.png": r.rev2Png,
  };

  const summary: Record<string, unknown> = {};

  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(join(dir, name), bytes);
    summary[name] = {
      ...Option.getOrUndefined(pngInfo(bytes)),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  }

  const rev1 = measureTotal(r.rev1Png);
  const rev2 = measureTotal(r.rev2Png);

  const proof = {
    scenario:
      "Locus wireframe (no text) -> figure with Total at the bottom; lasso arrow up (no text) -> Total at the top",
    files: summary,
    totalBox: { rev1, rev2 },
    checks: {
      rev1TotalAtBottom: rev1.relative > 0.8,
      rev2TotalAtTop: rev2.relative < 0.3,
      rev1UnchangedAfterRev2: Buffer.from(r.rev1PngAfter).equals(Buffer.from(r.rev1Png)),
    },
  };

  writeFileSync(join(dir, "proof.json"), `${JSON.stringify(proof, null, 2)}\n`);
  console.log(JSON.stringify(proof.checks));

  if (!Object.values(proof.checks).every(Boolean)) process.exitCode = 1;
} finally {
  await h.close();
}
