// The port that turns a laid-out section into PNG bytes. Layout (render.ts) is portable, drawing is
// not: each platform provides this service. Node uses resvg's native binding (resvg.ts).

import { Context, type Effect } from "effect";

import type { AppError } from "../core/errors.ts";
import type { SectionLayout, SectionRenderInput } from "./render.ts";

export class Rasterizer extends Context.Service<
  Rasterizer,
  {
    readonly sectionPng: (input: SectionRenderInput) => Effect.Effect<Uint8Array, AppError>;
    readonly sectionLayout: (input: SectionRenderInput) => SectionLayout;
  }
>()("manual/render/rasterizer") {}
