import { env } from "node:process";
import { expect, test } from "@playwright/test";

test("BinHex Workers verify independent forks with shared Wasm memory", async ({ page }) => {
  test.skip(env.OPFS_TEST_BINHEX_SHARED !== "1", "Run with the opt-in shared Wasm build.");
  await page.goto("/tests/browser/fixtures/xz.html");
  const results = await page.evaluate(async () => {
    const { readShared } = await import(
      "/tests/browser/fixtures/wasm.shared.ts" as string
    ) as typeof import("./fixtures/wasm.shared.ts");
    const root = "/crates/core/tests/fixtures/binhex";
    const fixture = async (name: string) => {
      const response = await fetch(`${root}/${name}`);
      if (!response.ok) throw new Error(`Missing BinHex fixture: ${name}`);
      return new Uint8Array(await response.arrayBuffer());
    };
    const [archive, corrupt, data, resource] = await Promise.all([
      fixture("runs.hqx"),
      fixture("resource-crc.hqx"),
      fixture("runs.data"),
      fixture("runs.resource"),
    ]);
    const cases = [
      { source: 0, flags: 0, offset: 7, size: 501 },
      { source: 0, flags: 1, offset: 11, size: 499 },
      { source: 1, flags: 1, offset: 1, size: 17 },
      { source: 0, flags: 8, offset: 9, size: 14 },
    ];
    const expected = [
      data.subarray(7, 508),
      resource.subarray(11, 510),
      new Uint8Array(17).fill(0xa5),
      data.subarray(9, 23),
    ];
    return (await readShared("binhex", [archive, corrupt], cases)).map(({ outputs, statuses, simd }) => ({
      statuses,
      simd,
      correct: outputs.every((bytes, index) =>
        bytes.length === expected[index]!.length && bytes.every((byte, at) => byte === expected[index]![at])
      ),
    }));
  });
  expect(results).toHaveLength(6);
  for (const result of results) expect(result).toEqual({ statuses: [0, 1, -4, 4], correct: true, simd: true });
});
