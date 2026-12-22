import { expect, test } from "@playwright/test";

test("the portable writer emits verified LZ4 frames without a host compressor", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/index.html");
  const result = await page.evaluate(async () => {
    const { createLz4Decoder, createLz4Encoder } = await import(
      "/src/codec/lz4/mod.ts" as string
    ) as typeof import("../../src/codec/lz4/mod.ts");
    const plain = Uint8Array.from({ length: 130239 }, (_, index) => index % 37);
    const source = new Blob([plain]).stream();
    const encoded = createLz4Encoder(source, { contentSize: plain.length, maxInputChunkBytes: plain.length });
    const stream = createLz4Decoder(encoded.stream);
    const decoded = new Uint8Array(await new Response(stream.stream).arrayBuffer());
    const writer = await encoded.finished;
    const reader = await stream.finished;
    return {
      exact: decoded.length === plain.length && decoded.every((byte, index) => byte === plain[index]),
      unlocked: !source.locked,
      compressedBlocks: writer.compressedBlocks,
      storedBlocks: writer.storedBlocks,
      verifiedBlocks: reader.verifiedBlocks,
      integrity: reader.integrity,
      smaller: writer.work.outputBytes < plain.length,
    };
  });
  expect(result).toEqual({
    exact: true,
    unlocked: true,
    compressedBlocks: 2,
    storedBlocks: 0,
    verifiedBlocks: 2,
    integrity: "checksum-verified",
    smaller: true,
  });
});
