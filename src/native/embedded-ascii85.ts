/**
 * Opens the packaged gzip-compressed Wasm from an Adobe Ascii85 string.
 *
 * The scalar variant is the default. Every call verifies and instantiates
 * its own private-memory module.
 *
 * @module
 */
import { decodeAscii85 } from "@std/encoding/ascii85";
import { embedded } from "./ascii85-bytes.ts";
import { unpackWasm } from "./compressed.ts";
import type { WasmVariantType } from "./embedded.ts";
import { createWasmNative, type WasmNative } from "./wasm.ts";

/** Decode, inflate and verify the selected artifact before instantiating it. */
export async function createAscii85EmbeddedWasmNative(variant: WasmVariantType = "scalar"): Promise<WasmNative> {
  return await createWasmNative(await unpackWasm(embedded[variant], decodeAscii85));
}
