/// <reference lib="webworker" />

import { serveSharedBzipBlockWorker } from "#src/native/shared.ts";
import { serveBzipBlockWorker } from "#src/codec/bzip/mod.ts";
import { createEmbeddedWasmNative } from "#src/native/embedded.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createWasmNative } from "#src/native/wasm.ts";

const options = new URL(globalThis.location.href).searchParams;
const variant = options.get("variant") === "simd" ? "simd" : "scalar";
const delivery = options.get("delivery");
if (options.has("shared")) {
  if (!options.has("silent")) serveSharedBzipBlockWorker(globalThis);
} else {
  serveBzipBlockWorker(
    globalThis,
    delivery === "gzip"
      ? () => createEmbeddedWasmNative(variant)
      : delivery === "inline"
      ? () => createRawEmbeddedWasmNative(variant)
      : delivery === "raw"
      ? async () =>
        createWasmNative(await fetch(variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm"))
      : undefined,
  );
}
