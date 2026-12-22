import { expect, test } from "@playwright/test";
import corpus from "../fixtures/bzip/independent.json" with { type: "json" };

test("portable BZip2 writes a complete multiblock member in the browser", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const input = corpus.fixtures.find(({ name }) => name === "multiblock")!;
  const result = await page.evaluate(async (body) => {
    const { createBzipEncoder, createBzipDecoder } = await import(
      "/src/codec/bzip/mod.ts" as string
    ) as typeof import("../../src/codec/bzip/mod.ts");
    const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
    const plain = Uint8Array.from(atob(body), (byte) => byte.charCodeAt(0));
    const encoder = createBzipEncoder(createByteSource(plain), { outputChunkBytes: 1023 });
    const packed = new Uint8Array(await new Response(encoder.stream).arrayBuffer());
    const decoder = createBzipDecoder(createByteSource(packed), { inputChunkBytes: 779 });
    const output = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
    return {
      exact: output.length === plain.length && output.every((byte, i) => byte === plain[i]),
      written: await encoder.finished,
      read: await decoder.finished,
    };
  }, input.body);
  expect(result).toMatchObject({
    exact: true,
    written: { status: "complete", blocks: 4 },
    read: { status: "complete", integrity: "checksum-verified", verifiedBlocks: 4 },
  });
});

const fixture = corpus.fixtures.find(({ name }) => name === "multiblock")!;
for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["file", "raw", "gzip"] as const) {
    test(`BZip2 writes exact members through ${delivery} ${variant} Wasm in the browser`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const result = await page.evaluate(async ({ body, variant, delivery }) => {
        const { createBzipEncoder } = await import(
          "/src/codec/bzip/write.ts" as string
        ) as typeof import("../../src/codec/bzip/write.ts");
        const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
        const { createEmbeddedWasmNative } = await import(
          "/src/native/embedded.ts" as string
        ) as typeof import("../../src/native/embedded.ts");
        const { createRawEmbeddedWasmNative } = await import(
          "/src/native/embedded-raw.ts" as string
        ) as typeof import("../../src/native/embedded-raw.ts");
        const { createWasmNative } = await import(
          "/src/native/wasm.ts" as string
        ) as typeof import("../../src/native/wasm.ts");
        using native = delivery === "gzip"
          ? await createEmbeddedWasmNative(variant)
          : delivery === "raw"
          ? await createRawEmbeddedWasmNative(variant)
          : await createWasmNative(
            await (await fetch(`/src/native/opfs${variant === "simd" ? "-simd" : ""}.wasm`)).arrayBuffer(),
          );
        const source = createByteSource(Uint8Array.from(atob(body), (character) => character.charCodeAt(0)));
        const portable = createBzipEncoder(source);
        const reference = new Uint8Array(await new Response(portable.stream).arrayBuffer());
        const expected = await portable.finished;
        const writer = createBzipEncoder(source, {
          encoderBackend: "native",
          native,
          outputChunkBytes: 1023,
          maxOutputBytes: reference.length,
        });
        const bytes = new Uint8Array(await new Response(writer.stream).arrayBuffer());
        const receipt = await writer.finished;
        return {
          exact: bytes.length === reference.length && bytes.every((byte, index) => byte === reference[index]),
          receipt,
          expected,
        };
      }, { body: fixture.body, delivery, variant });
      expect(result.exact).toBe(true);
      expect(result.receipt).toMatchObject({
        status: "complete",
        blocks: 4,
        steps: result.expected.steps,
        work: result.expected.work,
      });
    });
  }
}
