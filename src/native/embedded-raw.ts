/**
 * Opens the packaged base64 Wasm string without fetching or decompressing it.
 *
 * @module
 */
import { decodeWasmText, verifyWasm } from "./compressed.ts";
import type { WasmVariantType } from "./embedded.ts";
import { embedded } from "./raw-bytes.ts";
import { createWasmNative, type WasmNative } from "./wasm.ts";

/** Decodes and checks a raw embedded artifact before instantiating it. */
export async function createRawEmbeddedWasmNative(variant: WasmVariantType = "scalar"): Promise<WasmNative> {
  const entry = embedded[variant];
  return await createWasmNative(await verifyWasm(entry, decodeWasmText(entry.raw)));
}
