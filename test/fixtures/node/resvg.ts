// The Node rasterizer: resvg's native binding and the machine's fonts, for tests and the simulator.
// Hosted Manual draws with resvg's wasm build (apps/cloud/src/renderer/resvg.ts).

import { Resvg, type ResvgRenderOptions } from "@resvg/resvg-js";
import { Effect, Layer, Option } from "effect";
import { Base64 } from "effect/encoding";
import * as Rec from "effect/Record";

import { attempt } from "../../../src/core/errors.ts";
import { SERIF_FAMILY } from "../../../src/render/fontFamilies.ts";
import { FONT_FILES } from "../../../src/render/fontFiles.ts";
import { compositeSvg, detailSvg } from "../../../src/render/inkOverlay.ts";
import {
  Rasterizer,
  type InkCompositeInput,
  type InkDetailInput,
} from "../../../src/render/rasterizer.ts";
import { layoutSection, type SectionRenderInput } from "../../../src/render/render.ts";

export interface RenderConfig {
  readonly fontFile: Option.Option<string>;
  readonly fontFamily: string;
}

/**
 * Where Debian and Ubuntu install DejaVu Sans Mono, regular and bold. resvg finds system fonts on
 * Linux through fontconfig's files, which a slim image does not have: without this it draws no text.
 */
const DEJAVU_DIR = "/usr/share/fonts/truetype/dejavu";

/** A serif document looks the same everywhere, so it uses the bundled fonts and no font setting. */
const SERIF_OPTIONS = {
  font: {
    loadSystemFonts: false,
    fontFiles: Rec.values(FONT_FILES),
    defaultFontFamily: SERIF_FAMILY,
  },
  background: "#ffffff",
} satisfies ResvgRenderOptions;

/** Concrete monospace family per platform; resvg skips text whose font it cannot find. */
const systemMonospace = (): string =>
  process.platform === "darwin" ? "Menlo" : "DejaVu Sans Mono";

const fontSources = (fontFile: Option.Option<string>) =>
  Option.match(fontFile, {
    onNone: () => ({ loadSystemFonts: true, fontDirs: [DEJAVU_DIR] }),
    onSome: (file) => ({ loadSystemFonts: false, fontFiles: [file] }),
  });

const fontFamilyOf = (input: SectionRenderInput, config: RenderConfig): string =>
  input.typeface === "serif"
    ? SERIF_FAMILY
    : config.fontFamily === "monospace"
      ? systemMonospace()
      : config.fontFamily;

export const renderSectionPng = (input: SectionRenderInput, config: RenderConfig): Uint8Array => {
  const family = fontFamilyOf(input, config);
  const svg = layoutSection(input, family).svg;

  if (input.typeface === "serif") {
    return new Resvg(svg, SERIF_OPTIONS).render().asPng();
  }

  const options = {
    font: {
      ...fontSources(config.fontFile),
      defaultFontFamily: family,
      monospaceFamily: family,
    },
    background: "#ffffff",
  } satisfies ResvgRenderOptions;

  return new Resvg(svg, options).render().asPng();
};

/** The page with its ink, drawn whole: no text, so no font. */
export const renderInkCompositePng = ({ paths, png, size }: InkCompositeInput): Uint8Array =>
  new Resvg(compositeSvg(size, `data:image/png;base64,${Base64.encode(png)}`, paths), {
    font: { loadSystemFonts: false },
    background: "#ffffff",
  })
    .render()
    .asPng();

/** Black-on-white handwriting detail, drawn whole: pure vector paths, no font. */
const renderInkDetailPng = ({ content, size }: InkDetailInput): Uint8Array =>
  new Resvg(detailSvg(size, content), {
    font: { loadSystemFonts: false },
    background: "#ffffff",
  })
    .render()
    .asPng();

/** Sections drawn by resvg with the configured font. */
export const resvgRasterizerLayer = (config: RenderConfig) =>
  Layer.succeed(Rasterizer, {
    sectionPng: Effect.fn("Rasterizer.sectionPng")((input: SectionRenderInput) =>
      attempt(() => renderSectionPng(input, config)),
    ),
    sectionLayout: (input: SectionRenderInput) => layoutSection(input, fontFamilyOf(input, config)),
    inkCompositePng: Effect.fn("Rasterizer.inkCompositePng")((input: InkCompositeInput) =>
      attempt(() => renderInkCompositePng(input)),
    ),
    inkDetailPng: Effect.fn("Rasterizer.inkDetailPng")((input: InkDetailInput) =>
      attempt(() => renderInkDetailPng(input)),
    ),
  });
