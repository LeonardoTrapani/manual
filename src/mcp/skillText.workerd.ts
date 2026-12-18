// The `manual` skill's text in a Worker: the repository's skills/manual/SKILL.md, bundled as a Text
// module by the Worker's `rules` (apps/cloud/src/gateway/worker.ts). Node reads the same file
// instead (test/fixtures/skillText.node.ts); package.json's `#manual-skill` picks one.

import text from "../../skills/manual/SKILL.md";

export default text;
