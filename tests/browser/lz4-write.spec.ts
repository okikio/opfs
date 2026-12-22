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

test("the native LZ4 writer agrees across private scalar and SIMD Wasm deliveries", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/index.html");
  const observed = await page.evaluate(async () => {
    const { createLz4Encoder } = await import(
      "/src/codec/lz4/mod.ts" as string
    ) as typeof import("../../src/codec/lz4/mod.ts");
    const { createWasmNative } = await import(
      "/src/native/wasm.ts" as string
    ) as typeof import("../../src/native/wasm.ts");
    const { createRawEmbeddedWasmNative } = await import(
      "/src/native/embedded-raw.ts" as string
    ) as typeof import("../../src/native/embedded-raw.ts");
    const { createEmbeddedWasmNative } = await import(
      "/src/native/embedded.ts" as string
    ) as typeof import("../../src/native/embedded.ts");
    const plain = Uint8Array.from({ length: 135423 }, (_, index) => index % 47);
    const options = { contentSize: plain.length, outputChunkBytes: 17 };
    // Compare request receipts using the same boundaries for both providers.
    const open = () => {
      let offset = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset === plain.length) return controller.close();
          const end = Math.min(offset + 37123, plain.length);
          controller.enqueue(plain.subarray(offset, end));
          offset = end;
        },
      }, { highWaterMark: 0 });
    };
    const portable = createLz4Encoder(open(), options);
    const expected = new Uint8Array(await new Response(portable.stream).arrayBuffer());
    const results = [];
    for (const variant of ["scalar", "simd"] as const) {
      for (const delivery of ["raw", "inline", "gzip"] as const) {
        const file = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
        using native = delivery === "raw"
          ? await createWasmNative(await fetch(`/src/native/${file}`))
          : delivery === "inline"
          ? await createRawEmbeddedWasmNative(variant)
          : await createEmbeddedWasmNative(variant);
        const source = open();
        const encoder = createLz4Encoder(source, { ...options, native, encoderBackend: "native" });
        const actual = new Uint8Array(await new Response(encoder.stream).arrayBuffer());
        results.push({
          variant,
          delivery,
          exact: actual.length === expected.length && actual.every((byte, index) => byte === expected[index]),
          unlocked: !source.locked,
          receipt: await encoder.finished,
        });
      }
    }
    return { results, expected: await portable.finished };
  });
  expect(observed.results).toHaveLength(6);
  for (const actual of observed.results) {
    expect(actual).toMatchObject({ exact: true, unlocked: true, receipt: observed.expected });
  }
});
