import { registerHooks } from "node:module";
import * as Arr from "effect/Array";
import * as Str from "effect/String";

/**
 * Run as a process of its own: loads the portable service (src/api/layer.ts) and prints every
 * package or built-in that src/ imports on the way, one per line.
 */

const SOURCE = new URL("../../src/", import.meta.url).href;

const imported = new Set<string>();

registerHooks({
  resolve: (specifier, context, next) => {
    if (Str.startsWith(SOURCE)(context.parentURL ?? "") && !Str.startsWith(".")(specifier)) {
      imported.add(specifier);
    }

    return next(specifier, context);
  },
});

await import("../../src/api/layer.ts");

process.stdout.write(Arr.join(imported, "\n"));
