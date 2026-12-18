// The `manual` skill's text on Node, which only runs the tests and tools now (bin/manual.js): the
// repository's skills/manual/SKILL.md, read once when this module loads. A Worker bundles the same
// file instead (src/mcp/skillText.workerd.ts); package.json's `#manual-skill` picks one.

import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem } from "effect";

const SKILL_FILE = `${import.meta.dirname}/../../skills/manual/SKILL.md`;

const read = Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(SKILL_FILE));

export default await read.pipe(Effect.provide(NodeServices.layer), Effect.runPromise);
