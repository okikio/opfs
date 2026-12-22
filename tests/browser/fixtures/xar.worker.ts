/// <reference lib="webworker" />
import { serveXarBatchWorker, serveXarWorker } from "#src/archive/xar/mod.ts";
import { createEmbeddedWasmNative, type WasmVariantType } from "#src/native/embedded.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { serveSharedXarWorker } from "#src/native/shared.ts";
import { createWasmNative } from "#src/native/wasm.ts";

const query = new URL(import.meta.url).searchParams;
const backend = query.get("backend");
const variant = (query.get("variant") ?? "scalar") as WasmVariantType;
const delivery = query.get("delivery");

if (backend === "shared-wasm") {
  serveSharedXarWorker(globalThis);
} else if (backend === "wasm" || backend === "wasm-batch") {
  const serve = backend === "wasm-batch" ? serveXarBatchWorker : serveXarWorker;
  serve(globalThis, {
    openNative: async () =>
      delivery === "gzip"
        ? createEmbeddedWasmNative(variant)
        : delivery === "inline"
        ? createRawEmbeddedWasmNative(variant)
        : createWasmNative(await fetch(variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm")),
  });
} else if (backend === "portable" || backend === "portable-batch") {
  // Exercise the fallback with no host Wasm or compression support. Ordinary
  // shared input remains available when the test selects that transport.
  for (const name of ["CompressionStream", "DecompressionStream", "WebAssembly"]) {
    Object.defineProperty(globalThis, name, { configurable: true, value: undefined });
  }
  const serve = backend === "portable-batch" ? serveXarBatchWorker : serveXarWorker;
  serve(globalThis, { subtle: globalThis.crypto.subtle });
}
