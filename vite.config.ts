import { defineConfig } from "vite-plus";

import lint from "./oxlint.config.ts";

export default defineConfig({
  staged: {
    "*": "vp fmt --no-error-on-unmatched-pattern",
  },
  fmt: {
    // The published agent skill is copied byte for byte (agent-plugin/, and into agents' skill folders).
    // The font licence is upstream's, unmodified; its widths are generated (`pnpm fonts:widths`).
    ignorePatterns: [
      ...lint.ignorePatterns,
      "**/skills/manual/SKILL.md",
      "src/render/fonts/**/LICENSE.md",
      "src/render/serifMetrics.json",
    ],
  },
  lint,
  run: {
    cache: true,
  },
});
