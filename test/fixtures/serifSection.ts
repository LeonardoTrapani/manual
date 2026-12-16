import * as Arr from "effect/Array";

import type { Section } from "../../src/core/document.ts";

const FIGURE_ITEMS = "shapes" as const;

/** Every element a serif page can hold, with what tends to break one: long words, URLs, fallback glyphs. */

export const LONG_WORD =
  "Donaudampfschifffahrtselektrizitätenhauptbetriebswerkbauunterbeamtengesellschaft";

export const LONG_URL =
  "https://example.invalid/a/very/long/path/without/any/space/to/break/at/affine/offline/1234567890?query=perché";

export const FALLBACK_LINE = "Sync ↔ store, then ✓ and ⇒ again.";

export const ITALIAN =
  "«È già qui», dice l’editor. Perché la città è così? Più tardi, un caffè costa 3 € — o “niente”… ÀÈÉÌÎÒÓÙÚ.";

export const SERIF_SECTION = {
  id: "everything",
  title: "When can we say “Saved”?",
  figure: {
    width: 1260,
    height: 420,
    caption: "One write, and the copy that follows when the connection returns.",
    [FIGURE_ITEMS]: [
      { type: "rect", id: "frame", x: 2, y: 2, width: 1256, height: 416, strokeWidth: 3 },
      { type: "rect", id: "editor", x: 60, y: 130, width: 300, height: 150, radius: 8 },
      { type: "text", x: 210, y: 216, text: "Editor", weight: "bold", anchor: "middle" },
      { type: "line", x1: 360, y1: 205, x2: 880, y2: 205, strokeWidth: 4, arrow: "end" },
      { type: "text", x: 620, y: 180, text: "sync ↔ later", anchor: "middle" },
      { type: "ellipse", cx: 1030, cy: 205, rx: 150, ry: 85, fill: "black" },
      { type: "text", x: 1030, y: 216, text: "Store", size: 40, anchor: "middle", fill: "white" },
      { type: "text", x: 1240, y: 395, text: "perché è così", size: 28, anchor: "end" },
      { type: "text", x: 20, y: 395, text: "offline first", fill: "gray" },
    ],
  },
  body: Arr.join(
    [
      "The editor waits for the server to confirm the write. In the tunnel, the last sentence is still in memory, and closing the lid would lose it.",
      "# What the word promises",
      ITALIAN,
      "## Long things",
      `A long word: ${LONG_WORD}. A link: ${LONG_URL}`,
      FALLBACK_LINE,
      "### Before shipping",
      "- Close the lid while the connection is down, then open the same draft after a restart and look for the last line.",
      "- Più città, più caffè.",
      "1. Write the line to the device.\n2. Say “Saved”.\n3. Send it when the network returns.",
      '```\nconst saved = await store.write(draft);\n\n\tif (!saved) return retry("perché no"); // a comment long enough to run past the measure\n```',
      "![Your note on the second page](annotation:ann_note)",
      "The last line, again.",
    ],
    "\n\n",
  ),
} satisfies Section;
