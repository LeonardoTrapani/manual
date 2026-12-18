// PDFium compiled to WebAssembly (@embedpdf/pdfium: PDFium's BSD-3-Clause / Apache-2.0 code in an
// MIT wrapper, apps/cloud/LICENSES.md), driven by manual/src/render/pdfium.ts. Only the renderer
// Worker loads this module, and only inside workerd: the stack (alchemy.run.ts) must not reach it.
// The module is compiled by Cloudflare at deploy, as resvg's is: nothing is compiled at run time.

import { init } from "@embedpdf/pdfium";
import pdfiumWasm from "@embedpdf/pdfium/pdfium.wasm";
import { Effect, Option, Predicate } from "effect";
import { type EmscriptenImports, pdfiumEngine, type PdfiumInit } from "manual/src/render/pdfium.ts";
import type { PdfPagesJob } from "manual/src/render/pdfPages.ts";

import { RenderFailed, type PdfPagesAnswer } from "./contract.ts";

/** Emscripten's imports: all of the module's, of which the driver reads the heap's hook. */
type Imports = WebAssembly.Imports & EmscriptenImports;

const pdfiumInit: PdfiumInit<WebAssembly.Instance, Imports> = (overrides) => init(overrides);

const isMemory = (value: WebAssembly.ExportValue): value is WebAssembly.Memory =>
  Predicate.hasProperty(value, "buffer") && Predicate.hasProperty(value, "grow");

/** PDFium's memory, which Emscripten exports as `memory`; an instance without one is refused. */
const memoryOf = (instance: WebAssembly.Instance) =>
  Option.getOrThrowWith(
    Option.filter(Option.fromUndefinedOr(instance.exports["memory"]), isMemory),
    () => RenderFailed.make({ message: "PDFium exports no memory", cause: instance.exports }),
  );

/** One engine per isolate: its instance is made on the first job and dropped when it grows. */
const engine = pdfiumEngine<WebAssembly.Instance, Imports>(
  (imports) =>
    WebAssembly.instantiate(pdfiumWasm, imports).then((instance) => ({
      instance,
      memory: memoryOf(instance),
    })),
  pdfiumInit,
);

/** Draws the job's pages; a refusal of the PDF is an answer the space passes on to the agent. */
export const draw = (job: PdfPagesJob): Effect.Effect<PdfPagesAnswer> =>
  engine.draw(job).pipe(
    Effect.map((pages): PdfPagesAnswer => ({ drawn: true, pages })),
    Effect.catch((error) =>
      Effect.succeed<PdfPagesAnswer>({
        drawn: false,
        status: error.status,
        code: error.code,
        message: error.message,
      }),
    ),
  );
