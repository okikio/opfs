/// <reference lib="webworker" />

import { serveLz4EncodeWorker } from "#src/codec/lz4/mod.ts";
import { createEmbeddedWasmNative } from "#src/native/embedded.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createWasmNative } from "#src/native/wasm.ts";

const query = new URL(import.meta.url).searchParams;
const variant = query.get("variant") === "simd" ? "simd" : "scalar";
switch (query.get("delivery")) {
  case "raw":
    serveLz4EncodeWorker(globalThis, async () => {
      const asset = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
      const response = await fetch(`/src/native/${asset}`);
      if (!response.ok) throw new Error(`Cannot load ${asset}.`);
      return await createWasmNative(response);
    });
    break;
  case "inline":
    serveLz4EncodeWorker(globalThis, () => createRawEmbeddedWasmNative(variant));
    break;
  case "gzip":
    serveLz4EncodeWorker(globalThis, () => createEmbeddedWasmNative(variant));
    break;
  default:
    serveLz4EncodeWorker(globalThis);
}
