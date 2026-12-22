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
