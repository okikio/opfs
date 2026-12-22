import { expect, test } from "@playwright/test";
import type { LzoProfileType } from "./fixtures/lzo.ts";

test("reads and writes raw LZO1X with the portable browser codec", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/index.html");
  const result = await page.evaluate(async () => {
    const { decodeLzo1x, encodeLzo1x } = await import(
      "/src/codec/lzo/mod.ts" as string
    ) as typeof import("#src/codec/lzo/mod.ts");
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

const profiles: LzoProfileType[] = [{ variant: "typescript", delivery: "raw" }];
for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip", "gzip-ascii85"] as const) profiles.push({ variant, delivery });
}

for (const profile of profiles) {
  test(`LZO1X ${profile.variant} ${profile.delivery} in a page and dedicated Workers`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const result = await page.evaluate(async (profile) => {
      if (!crossOriginIsolated) throw new Error("Shared input requires a cross-origin isolated page.");
      const { exchangeLzo } = await import(
        "/tests/browser/fixtures/lzo.ts" as string
      ) as typeof import("./fixtures/lzo.ts");
      const fixture: { tiny: string } = await (await fetch("/tests/fixtures/lzo/liblzo2.json")).json();
      const source = Uint8Array.from(atob(fixture.tiny), (value) => value.charCodeAt(0));
      const local = await exchangeLzo(source, profile);
      async function inWorker(input: ArrayBuffer | SharedArrayBuffer) {
        new Uint8Array(input).set(source);
        const worker = new Worker("/tests/browser/fixtures/lzo.worker.ts", { type: "module" });
        try {
          const reply = new Promise<{ plain: Uint8Array; packed: Uint8Array }>((resolve, reject) => {
            worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data);
            worker.onerror = ({ message }) => reject(new Error(message));
            worker.onmessageerror = () => reject(new TypeError("Could not read the LZO1X Worker reply."));
          });
          worker.postMessage({ input, profile }, input instanceof ArrayBuffer ? [input] : []);
          const { plain, packed } = await reply;
          return { plain: [...plain], packed: [...packed], inputBytes: input.byteLength };
        } finally {
          worker.terminate();
        }
      }
      return {
        local: { plain: [...local.plain], packed: [...local.packed] },
        transferred: await inWorker(new ArrayBuffer(source.length)),
        shared: await inWorker(new SharedArrayBuffer(source.length)),
      };
    }, profile);
    const expected = { plain: [0, 128, 255], packed: [20, 0, 128, 255, 17, 0, 0] };
    expect(result).toEqual({
      local: expected,
      transferred: { ...expected, inputBytes: 0 },
      shared: { ...expected, inputBytes: expected.packed.length },
    });
  });
}
