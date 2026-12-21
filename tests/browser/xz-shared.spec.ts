import { env } from "node:process";
import { expect, test } from "@playwright/test";

test("XZ Workers decode disjoint ranges in one shared Wasm memory", async ({ page }) => {
  test.skip(env.OPFS_TEST_XZ_SHARED !== "1", "Run with the opt-in shared Wasm build.");
  await page.goto("/tests/browser/fixtures/xz.html");

  const results = await page.evaluate(async () => {
    const { readShared } = await import(
      "/tests/browser/fixtures/wasm.shared.ts" as string
    ) as typeof import("./fixtures/wasm.shared.ts");
    const source = new Uint8Array(await (await fetch("/crates/core/tests/fixtures/xz.xz")).arrayBuffer());
    const calls = [{ source: 0, offset: 4000, size: 96 }, { source: 0, offset: 4096, size: 4096 }, {
      source: 0,
      offset: 8192,
      size: 408,
    }];
    return (await readShared("xz", [source], calls)).map(({ outputs, statuses, simd }) => ({
      statuses,
      simd,
      correct: outputs.every((bytes, lane) =>
        bytes.every((byte, index) => {
          const at = calls[lane]!.offset + index;
          return byte === (at * 71 + Math.floor(at / 256)) % 256;
        })
      ),
    }));
  });
  expect(results).toHaveLength(6);
  for (const result of results) expect(result).toEqual({ statuses: [0, 0, 0], correct: true, simd: true });
});
