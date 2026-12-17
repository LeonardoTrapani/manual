declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}

declare module "*.ttf" {
  const font: ArrayBuffer;
  export default font;
}
