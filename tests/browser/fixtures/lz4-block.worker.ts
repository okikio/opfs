/// <reference lib="webworker" />

import { serveLz4BlockWorker } from "#src/codec/lz4/mod.ts";
import { createEmbeddedWasmNative } from "#src/native/embedded.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createWasmNative } from "#src/native/wasm.ts";

const query = new URL(import.meta.url).searchParams;
const variant = query.get("variant") === "simd" ? "simd" : "scalar";
switch (query.get("delivery")) {
  case "raw":
    serveLz4BlockWorker(
      globalThis,
      async () =>
        await createWasmNative(
          await fetch(variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm"),
        ),
    );
    break;
  case "inline":
    serveLz4BlockWorker(globalThis, () => createRawEmbeddedWasmNative(variant));
    break;
  case "gzip":
    serveLz4BlockWorker(globalThis, () => createEmbeddedWasmNative(variant));
    break;
  default:
    serveLz4BlockWorker(globalThis);
}
