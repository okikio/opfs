import { expect, test } from "@playwright/test";

test("reads and writes raw LZO1X with the portable browser codec", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/index.html");
  const result = await page.evaluate(async () => {
    const { decodeLzo1x, encodeLzo1x } = await import(
      "/src/codec/lzo.ts" as string
    ) as typeof import("#src/codec/lzo.ts");
    const { createByteSource } = await import("/src/source.ts" as string) as typeof import("#src/source.ts");
    const fixture: { tiny: string } = await (await fetch("/tests/fixtures/lzo/liblzo2.json")).json();
    const packed = Uint8Array.from(atob(fixture.tiny), (value) => value.charCodeAt(0));
    const independent = await decodeLzo1x(createByteSource(packed), { readBytes: 1 });
    const encoded = encodeLzo1x(independent);
    const decoded = await decodeLzo1x(createByteSource(encoded));
    return { origin: Array.from(independent), decoded: Array.from(decoded), isolated: crossOriginIsolated };
  });
  expect(result).toEqual({ origin: [0, 128, 255], decoded: [0, 128, 255], isolated: false });
});
