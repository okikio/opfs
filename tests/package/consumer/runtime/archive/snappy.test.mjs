/** Exercise the installed Snappy leaf and its bundled Wasm assets against independent wire bytes. */
import { rejects } from "node:assert/strict";
import { describe, it } from "node:test";
import { createByteSource } from "@okikio/opfs/source";
import { readSnappy, writeSnappy } from "@okikio/opfs/archive/snappy";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";
import { createRawEmbeddedWasmNative } from "@okikio/opfs/native/embedded-raw";
import { assertBytes, fromBase64 } from "../../bytes.mjs";
import fixture from "../../data/archive/snappy.json" with { type: "json" };

const wire = fromBase64(fixture.wire);
const input = new Uint8Array(65545);
input.set(new TextEncoder().encode("opfs".repeat(16384)));
input.set(new TextEncoder().encode("123456789"), 65536);

async function checkWriter(native) {
  let writes = 0;
  const packets = await Array.fromAsync(writeSnappy(
    createByteSource(input),
    native
      ? {
        native: {
          writeSnappyChunk(strategy, source) {
            writes++;
            return native.writeSnappyChunk(strategy, source);
          },
        },
      }
      : {},
  ));
  if (packets.length !== 3 || writes !== (native ? 2 : 0)) throw new Error("Packed Snappy writer dispatch changed");
  assertBytes(packets[0], wire.subarray(0, 10));
  assertBytes(packets[1], wire.subarray(...fixture.compressed));
  assertBytes(packets[2], wire.subarray(...fixture.stored));
  const frames = await Array.fromAsync(readSnappy(createByteSource(wire), { native }));
  if (frames.length !== 3 || frames[2].length !== 0) {
    throw new Error("Packed Snappy reader changed its chunk boundaries");
  }
  assertBytes(frames[0], input.subarray(0, 65536));
  assertBytes(frames[1], input.subarray(65536));
}

describe("packed Snappy framing", () => {
  it("reads the independent frame and writes its compressed and stored packets", async () => {
    await checkWriter(undefined);
    const damaged = wire.slice();
    damaged[fixture.stored[0] + 4] ^= 1;
    const cursor = readSnappy(createByteSource(damaged));
    assertBytes((await cursor.next()).value, input.subarray(0, 65536));
    await rejects(cursor.next(), /CRC32C/u);
  });

  for (const variant of ["scalar", "simd"]) {
    for (const [delivery, open] of [["inline", createRawEmbeddedWasmNative], ["gzip", createEmbeddedWasmNative]]) {
      it(`reads and writes with installed ${delivery} ${variant} Wasm`, async () => {
        using native = await open(variant);
        if (!native.writeSnappyChunk || !native.readSnappyChunk) throw new Error("Packed Wasm lacks Snappy kernels");
        await checkWriter(native);
      });
    }
  }
});
