// Lint config for the whole repo; vite.config.ts uses it as `lint` and `fmt` reuses its ignores.
// anti-slop is vendored in tools/oxlint/anti-slop from K-Mistele/anti-slop (see its UPSTREAM.md),
// without the rules that ask a paid decision model (Jev, diff rules). Run it through
// `effect-tsgo --tsrs-lint`, which loads the Effect rules (`effecttsgo/*`); plain `vp lint` rejects them.
//
// Effect rules cover the server and every future apps/* and packages/* package. The Supernote plugin
// (plugin/, React Native) and the repo's Node tooling (tools/) are not Effect programs, so they get
// every rule except the Effect families.
// `pnpm lint` gates changes against existing debt (tools/lint-ratchet); `pnpm lint:strict` runs this
// config on everything with no comparison.
import { presets } from "@effect/tsgo/oxlint-presets";
import * as Arr from "effect/Array";
import * as Record from "effect/Record";
import * as Str from "effect/String";
import type { OxlintConfig } from "vite-plus/lint";

type Severity = "error" | "warn" | "off";

const effectTsgoPresets = Record.values(presets);

const effectTsgoRules = Record.fromIterableWith(
  Arr.flatMap(effectTsgoPresets, (preset) => Record.keys<string, unknown>(preset.rules ?? {})),
  (rule): [string, Severity] => [rule, "error"],
);

const testFiles = ["**/*.test.*", "**/*.spec.*", "**/test/**", "**/tests/**", "**/__tests__/**"];

// The Effect families: effect-tsgo's diagnostics and the Effect plugins.
const effectFamilies = ["effecttsgo/", "anti-slop-effect/", "effect/", "enfect/"];

const effectRulesOff = <A>(rules: Record.ReadonlyRecord<string, A>) =>
  Record.map(
    Record.filter(rules, (_, rule) =>
      Arr.some(effectFamilies, (family) => Str.startsWith(family)(rule)),
    ),
    (): Severity => "off",
  );

// The rules stay inline in `rules: { ... }`: `pnpm integrity` reads them as text to catch a
// lowered or removed rule.
const config = {
  extends: effectTsgoPresets,
  ignorePatterns: [
    ".agent/**",
    ".agents/**",
    ".claude/**",
    ".codex/**",
    ".cursor/**",
    ".t3/**",
    "tools/oxlint/anti-slop/**",
  ],
  jsPlugins: [
    { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
    { name: "anti-slop", specifier: "./tools/oxlint/anti-slop/index.ts" },
    { name: "anti-slop-effect", specifier: "./tools/oxlint/anti-slop/effect/index.ts" },
    { name: "anti-slop-martinfowler", specifier: "./tools/oxlint/anti-slop/martinfowler/index.ts" },
    { name: "landmines", specifier: "./tools/oxlint/anti-slop/plugins/landmines.ts" },
    { name: "ai-guard", specifier: "./tools/oxlint/anti-slop/plugins/ai-guard.ts" },
    { name: "effect", specifier: "./tools/oxlint/anti-slop/plugins/effect.ts" },
    { name: "enfect", specifier: "./tools/oxlint/anti-slop/plugins/enfect.ts" },
  ],
  rules: {
    ...effectTsgoRules,
    "effecttsgo/missing-pipeable-signature": "off",
    // Manual pins exact Effect 4 versions in the catalog and uses its unstable modules on purpose.
    "effecttsgo/api-stability-leak": "off",
    "effecttsgo/unstable-api-usage": "off",
    // Effect UI and other preview packages mark every export experimental; versions are pinned instead.
    "effecttsgo/experimental-api-usage": "off",

    "vite-plus/prefer-vite-plus-imports": "error",
    "oxc/no-accumulating-spread": "error",
    complexity: ["warn", { max: 15 }],
    "typescript/no-explicit-any": "error",
    "typescript/no-non-null-assertion": "error",

    "anti-slop/max-ternary-depth": ["error", { maxDepth: 2 }],
    "anti-slop/no-array-filter-map": "error",
    "anti-slop/no-chained-type-assertions": "error",
    "anti-slop/no-conditional-spread": "error",
    "anti-slop/no-dev-env-branch": "error",
    "anti-slop/no-disabled-type-assertion-rules": "error",
    "anti-slop/no-instanceof": "error",
    "anti-slop/no-known-value-widening": "error",
    "anti-slop/no-module-mocking": "error",
    "anti-slop/no-object-parameters": "error",
    "anti-slop/no-reduce-accumulator-copy": "error",
    "anti-slop/no-reflect-apply": "error",
    "anti-slop/no-reflect-get": "error",
    "anti-slop/no-reprovide-ambient-service": "error",
    "anti-slop/no-runtime-typeof": "error",
    "anti-slop/no-shape-in-symbol-names": "error",
    "anti-slop/no-unknown-parameters": "error",
    "anti-slop/no-unknown-returns": "error",
    "anti-slop/no-unknown-type-aliases": "error",
    "anti-slop/no-unsafe-dictionary-type": "error",
    "anti-slop/no-widen-then-assert": "error",
    "anti-slop/require-readable-spacing": "error",
    "anti-slop/require-safety-comment-for-type-assertion": "error",

    "anti-slop-effect/no-manual-effect-error-tag": "error",
    "anti-slop-effect/no-manual-tag-comparison": "error",
    "anti-slop-effect/no-manual-tagged-construction": "error",
    "anti-slop-effect/no-manual-tagged-type": "error",
    "anti-slop-effect/no-ordie-in-service-construction": "error",
    "anti-slop-effect/no-service-constructor-imports": "error",
    "anti-slop-effect/no-service-parameters": "error",
    "anti-slop-effect/no-static-effect-service-forwarders": "error",
    "anti-slop-effect/no-test-code-in-src": "error",
    "anti-slop-effect/no-unbounded-retry": "error",
    "anti-slop-effect/prefer-effect-match": "error",
    "anti-slop-effect/prefer-tagged-error-handling": "error",
    "anti-slop-effect/prefer-yield-service": "error",
    "anti-slop-effect/require-cause-when-narrowing": "error",
    "anti-slop-effect/require-operation-span": "error",
    "anti-slop-effect/require-service-make-layer": "error",
    "anti-slop-effect/stream-large-files": "error",
    "anti-slop-effect/throw-in-effect-gen": "error",

    "anti-slop-martinfowler/global-data": "warn",
    "anti-slop-martinfowler/long-function": ["warn", { maxStatements: 30, maxLines: 80 }],
    "anti-slop-martinfowler/long-parameter-list": ["warn", { max: 4 }],
    "anti-slop-martinfowler/loops": "warn",
    "anti-slop-martinfowler/mutable-data": "warn",
    "anti-slop-martinfowler/mysterious-name": "warn",
    "anti-slop-martinfowler/repeated-switches": "warn",

    "landmines/strict-msw": "error",
    "landmines/no-fixed-sleep": "error",
    "landmines/no-unsignaled-poll": "error",
    "landmines/no-flake-masking": "error",

    "ai-guard/no-placeholder-implementation": "error",
    "ai-guard/no-test-env-branch": "error",
    "ai-guard/no-tautological-assertion": "error",
    "ai-guard/no-assertionless-test": "error",
    "ai-guard/no-undeclared-import": "error",
    "ai-guard/no-silent-fallback": "error",

    "effect/noAliasTestLayer": "error",
    "effect/noEagerAcquire": "error",
    "effect/noManagedRuntimeInEffect": "error",
    "effect/noPerCallCacheConstruction": "error",
    "effect/noPointFreeLog": "error",
    "effect/noRunCollectOnUnboundedStream": "error",
    "effect/noSilentCatchAll": "error",
    "effect/noUnboundedConcurrency": "error",
    "effect/requireSuppressionReason": "error",
    "effect/requireForceKillAfter": "error",

    "enfect/effect-promise-vs-trypromise": "error",
    "enfect/prefer-redacted-config": "error",
    "enfect/avoid-option-getorthrow": "error",
    "enfect/effect-run-in-body": "error",
    "enfect/no-cause-in-http-response": "error",
    "enfect/no-effect-ignore-then-as": "error",
    "enfect/avoid-expect-in-if": "error",
    "enfect/yield-in-for-loop": "warn",
    "enfect/prefer-duration-constructors": "error",
    "enfect/avoid-mutable-state": "error",
    "enfect/prefer-option-over-null": "error",
  },
  options: { typeAware: true },
} satisfies OxlintConfig;

export default {
  ...config,
  overrides: [
    {
      files: testFiles,
      rules: {
        complexity: "off",
        "anti-slop-effect/throw-in-effect-gen": "off",
        "effect/noUnboundedConcurrency": "off",
        "enfect/effect-promise-vs-trypromise": "off",
        "enfect/avoid-option-getorthrow": "off",
        "enfect/effect-run-in-body": "off",
      },
    },
    // Entry points, the only files that may run an Effect: the CLI's main and, when they exist,
    // each app's main.
    {
      files: ["src/cli.ts", "apps/*/src/main.ts"],
      rules: {
        "enfect/effect-run-in-body": "off",
      },
    },
    // Not Effect programs: the Supernote plugin (React Native on the device, Node for its build
    // scripts and tests) and the repo's own Node tooling (tools/).
    {
      files: ["plugin/**", "tools/**"],
      rules: effectRulesOff(config.rules),
    },
  ],
} satisfies OxlintConfig;
