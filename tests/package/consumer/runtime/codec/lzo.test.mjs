import { it } from "node:test";
import { decodeLzo1x, encodeLzo1x } from "@okikio/opfs/codec/lzo";
import { createByteSource } from "@okikio/opfs/source";
import { assertBytes, fromBase64 } from "../../bytes.mjs";
import fixture from "../../data/archive/lzo.json" with { type: "json" };

it("reads a liblzo2 block and writes an owned block from the installed LZO codec", async () => {
  const packed = createByteSource(fromBase64(fixture.tiny));
  const bytes = Uint8Array.of(0, 128, 255);
  assertBytes(await decodeLzo1x(packed, { readBytes: 1, decodedBytes: bytes.length }), bytes);
  assertBytes(await decodeLzo1x(createByteSource(encodeLzo1x(bytes))), bytes);
});
