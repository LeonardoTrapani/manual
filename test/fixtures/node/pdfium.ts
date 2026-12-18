// The PDF engine of the tests' compositions: the same PDFium build and driver the renderer Worker
// uses (src/render/pdfium.ts), compiled from the package's own .wasm file when the layer is built.

import { NodeServices } from "@effect/platform-node";
import { init } from "@embedpdf/pdfium";
import { Effect, FileSystem, Layer, Path } from "effect";

import {
  type EmscriptenImports,
  type PdfiumInit,
  pdfiumEngine,
} from "../../../src/render/pdfium.ts";
import { PdfPageRenderer } from "../../../src/render/pdfPages.ts";

declare const wasmModule: unique symbol;

/** A compiled WebAssembly module, as this file only passes it on. */
interface WasmModule {
  readonly [wasmModule]: true;
}

/** A module's memory, as WebAssembly.Memory is. */
interface WasmMemory {
  readonly buffer: ArrayBuffer;
  readonly grow: (pages: number) => number;
}

/** An instance of one, of which this file reads only its memory. */
interface WasmInstance {
  readonly exports: { readonly memory: WasmMemory };
}

/** The part of the WebAssembly API used here: the repository's types include no DOM library. */
declare const WebAssembly: {
  readonly Module: new (bytes: Uint8Array) => WasmModule;
  readonly instantiate: (module: WasmModule, imports: EmscriptenImports) => Promise<WasmInstance>;
};

const pdfiumInit: PdfiumInit<WasmInstance> = (overrides) => init(overrides);

/** Makes an instance of the compiled module: WebAssembly.instantiate, or a test's stand-in. */
export type Instantiate = (wasm: WasmModule, imports: EmscriptenImports) => Promise<WasmInstance>;

/** WebAssembly's own instantiation. */
export const instantiateNative: Instantiate = (wasm, imports) =>
  WebAssembly.instantiate(wasm, imports);

/** The package's own .wasm file, compiled. */
export const compiledPdfium = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const where = new URL(import.meta.resolve("@embedpdf/pdfium/pdfium.wasm"));
  const file = yield* path.fromFileUrl(where);
  const bytes = yield* fs.readFile(file);

  return new WebAssembly.Module(bytes);
});

/** An engine over the compiled module, as the renderer Worker has one. */
export const nodePdfiumEngine = (
  wasm: WasmModule,
  instantiate: Instantiate = instantiateNative,
  options?: { readonly deadlineMillis: number },
) =>
  pdfiumEngine(
    (imports) =>
      instantiate(wasm, imports).then((instance) => ({
        instance,
        memory: instance.exports.memory,
      })),
    pdfiumInit,
    options,
  );

/** Pages drawn by PDFium in this process, from the package's own .wasm file. */
export const pdfiumPagesLayer = Layer.unwrap(
  Effect.map(compiledPdfium, (wasm) =>
    Layer.succeed(PdfPageRenderer, { draw: nodePdfiumEngine(wasm).draw }),
  ),
).pipe(Layer.provide(NodeServices.layer));
