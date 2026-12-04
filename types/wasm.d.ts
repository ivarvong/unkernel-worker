// SPDX-License-Identifier: MIT
declare module "*.wasm" { const m: WebAssembly.Module; export default m; }
declare module "*.bin" { const b: ArrayBuffer; export default b; }
declare module "*.txt" { const s: string; export default s; }
