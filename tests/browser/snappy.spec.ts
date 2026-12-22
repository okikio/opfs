import { expect, test } from "@playwright/test";

test("portable Snappy verifies independent chunk bytes in a browser", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const observed = await page.evaluate(async () => {
    const { readSnappy } = await import(
      "/src/archive/snappy.ts" as string
    ) as typeof import("../../src/archive/snappy.ts");
    const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
    const response = await fetch("/crates/core/tests/fixtures/snappy/libsnappy.sz");
    if (!response.ok) throw new Error("Missing Snappy fixture.");
    const wire = new Uint8Array(await response.arrayBuffer());
    const stream = readSnappy(createByteSource(wire), { maxDecodedBytes: 65545, maxOutputBytes: 65545 });
    const chunks: Uint8Array[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    const [first, second, empty] = chunks;
    if (!first || !second || !empty) throw new Error("Snappy returned an incomplete chunk sequence.");

    wire[3119] = wire[3119]! ^ 1;
    const damaged = readSnappy(createByteSource(wire));
    await damaged.next();
    let refused = false;
    try {
      await damaged.next();
    } catch (error) {
      refused = error instanceof Error && error.message.includes("CRC32C");
    }
    const pattern = new TextEncoder().encode("opfs");
    return {
      compressed: first.length === 65536 && first.every((byte, at) => byte === pattern[at % 4]),
      stored: new TextDecoder().decode(second),
      empty: empty.byteLength,
      complete: chunks.length === 3,
      refused,
    };
  });
  expect(observed).toEqual({ compressed: true, stored: "123456789", empty: 0, complete: true, refused: true });
});
