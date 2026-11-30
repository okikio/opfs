/** The installed package resolves the Wasm kernels through its exports map, and the adapter accepts the module. */
import { describe, it } from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createWasmNative } from "@okikio/opfs/native/wasm";

describe("packed native kernels", () => {
  it("resolves @okikio/opfs/native/opfs.wasm and runs CRC-32", async () => {
    if ("Deno" in globalThis) {
      // The consumer test runs Deno without read access; Deno loads a Wasm module as a module import instead.
      const module = await import("@okikio/opfs/native/opfs.wasm");
      if (module.opfs_abi_version() !== 1) throw new Error("Packed Wasm protocol mismatch");
      return;
    }
    const url = import.meta.resolve("@okikio/opfs/native/opfs.wasm");
    using native = await createWasmNative(await readFile(fileURLToPath(url)));
    const state = native.crc32(new TextEncoder().encode("123456789"));
    if (((state ^ 0xffffffff) >>> 0) !== 0xcbf43926) throw new Error("Packed Wasm CRC-32 mismatch");
  });
});
