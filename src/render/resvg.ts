// The Node rasterizer: resvg's native binding and the machine's fonts. Nothing portable imports it.

import { Resvg, type ResvgRenderOptions } from "@resvg/resvg-js";
import { Effect, Layer, Option } from "effect";

import type { RenderConfig } from "../config.ts";
import { attempt } from "../core/errors.ts";
import { Rasterizer } from "./rasterizer.ts";
import { layoutSection, type SectionRenderInput } from "./render.ts";

/**
 * Where Debian and Ubuntu install DejaVu Sans Mono, regular and bold. resvg finds system fonts on
 * Linux through fontconfig's files, which a slim image does not have: without this it draws no text.
 */
const DEJAVU_DIR = "/usr/share/fonts/truetype/dejavu";

/** Concrete monospace family per platform; resvg skips text whose font it cannot find. */
const systemMonospace = (): string =>
  process.platform === "darwin" ? "Menlo" : "DejaVu Sans Mono";

const fontSources = (fontFile: Option.Option<string>) =>
  Option.match(fontFile, {
    onNone: () => ({ loadSystemFonts: true, fontDirs: [DEJAVU_DIR] }),
    onSome: (file) => ({ loadSystemFonts: false, fontFiles: [file] }),
  });

export const renderSectionPng = (input: SectionRenderInput, config: RenderConfig): Uint8Array => {
  const family = config.fontFamily === "monospace" ? systemMonospace() : config.fontFamily;

  const options = {
    font: {
      ...fontSources(config.fontFile),
      defaultFontFamily: family,
      monospaceFamily: family,
    },
    background: "#ffffff",
  } satisfies ResvgRenderOptions;

  return new Resvg(layoutSection(input, family).svg, options).render().asPng();
};

/** Sections drawn by resvg with the configured font. */
export const resvgRasterizerLayer = (config: RenderConfig) =>
  Layer.succeed(Rasterizer, {
    sectionPng: Effect.fn("Rasterizer.sectionPng")((input: SectionRenderInput) =>
      attempt(() => renderSectionPng(input, config)),
    ),
  });
