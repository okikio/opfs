import { createRequire } from "node:module";
import { join } from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { createNodeNative, type NodeAddon } from "#src/native/node.ts";
import { equivalence } from "./kernels.ts";
import {
  deflateEquivalence,
  deflateWriteEquivalence,
  fixedDeflateEquivalence,
  streamingDeflateEquivalence,
  streamingDeflateWriteEquivalence,
} from "#tests/native/deflate.ts";
import { binHexEquivalence } from "#tests/native/binhex.ts";
import { xzEquivalence } from "#tests/native/xz.ts";

/** `mise run build:native` writes the addon here; CI sets `OPFS_NATIVE_DIR` to the downloaded build. */
const folder = process.env.OPFS_NATIVE_DIR ?? join(process.cwd(), ".tmp", "native");
const addon = () => createRequire(import.meta.url)(join(folder, "opfs.node")) as NodeAddon;

describe("Node-API addon kernels", () => {
  equivalence(() => createNodeNative(addon()));

  it("decodes exact buffered raw, zlib and gzip streams", async () => {
    const native = createNodeNative(addon());
    await deflateEquivalence(native.readDeflate);
    await streamingDeflateEquivalence(native);
  });

  it("writes exact stored and fixed raw, zlib and gzip streams", async () => {
    const native = createNodeNative(addon());
    await deflateWriteEquivalence(native.writeDeflate);
    await streamingDeflateWriteEquivalence(native);
    await fixedDeflateEquivalence(native);
  });

  it("reads a verified BinHex fork through the addon", async () => {
    await binHexEquivalence(createNodeNative(addon()).readBinHex);
  });

  it("reads an indexed XZ range", async () => {
    await xzEquivalence(createNodeNative(addon()).readXz);
  });

  it("refuses an addon with another protocol version", () => {
    expect(() => createNodeNative({ ...addon(), ABI_VERSION: 2 })).toThrow(TypeError);
  });
});
