# anti-slop (vendored)

- Source: https://github.com/K-Mistele/anti-slop, a fork of https://github.com/dmmulroy/anti-slop
- Commit: 13b020367525e8c6efe6cede8f387697b2a8d907 (no tag; `package.json` says 0.1.2)
- Copied unchanged from a checkout that installed it with that commit's
  `skills/install-anti-slop/scripts/install.mjs`; this directory holds a subset of what the installer copies.
- `LICENSE` is the source repository's root MIT license (Dillon Mulroy). `vendor/eslint-stylistic/LICENSE` is
  ESLint Stylistic's MIT license for the vendored `padding-line-between-statements`; see its `UPSTREAM.md`.

## What is here

Only the deterministic, local parts. Nothing in this directory calls the network.

- Plugins: `index.ts`, `effect/index.ts`, `martinfowler/index.ts`, `plugins/{landmines,ai-guard,effect,enfect}.ts`.
  `xstate/` is unused and kept as upstream ships it.
- Scripts: `modes/lint.ts` (`pnpm lint:strict`) and `integrity/run.ts` (`pnpm integrity`, through
  `tools/lint-ratchet/run.ts integrity`, which passes the reference commit as `--base`).
- `diff-rules/git.ts` only, because `integrity/checks.ts` imports it.

## Deviations

- No edits to the vendored files.
- Left out: the Jev rules (`jev/`, `martinfowler/jev-*.ts`, the `oxlint-plugin-jev` fork) and the rest of
  `diff-rules/`. Both ask a paid decision model over the network.
- `modes/lint.ts` still strips the Jev credential variables for its `commit` stage; with no Jev plugin
  configured this changes nothing.
- `@interfere/landmines` is pinned at 0.1.1: 0.2.0 and later drop the `./testing` export that
  `plugins/landmines.ts` imports.
- `@effect/tsgo` is 0.73.7, which lists Oxlint 1.94.0 and tsrs 7.1.0-beta.tsrs4, the versions Vite+ 1.8.0 pins.

## Updating

Follow `skills/install-anti-slop/references/update.md` from the upstream commit you update to: stage the new
upstream copy beside this one, three-way merge against the commit above, keep the subset above, then update
this file.
