// Where the bundled fonts of serif documents are on disk, for Node: the local rasterizer and the
// script that measures them. Hosted Manual bundles the same files (apps/cloud/src/renderer/resvg.ts).

import { fileURLToPath } from "node:url";

const SERIF_DIR = `${import.meta.dirname}/fonts/source-serif-4`;

export const FONT_FILES = {
  serifRegular: `${SERIF_DIR}/SourceSerif4-Regular.ttf`,
  serifBold: `${SERIF_DIR}/SourceSerif4-Bold.ttf`,
  monoRegular: fileURLToPath(import.meta.resolve("dejavu-fonts-ttf/ttf/DejaVuSansMono.ttf")),
  monoBold: fileURLToPath(import.meta.resolve("dejavu-fonts-ttf/ttf/DejaVuSansMono-Bold.ttf")),
} as const;
