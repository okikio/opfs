import { test } from "@playwright/test";

test("measures a complete Lzip write with private or shared SIMD Wasm", async ({ page, browserName }, info) => {
  test.setTimeout(120_000);
  await page.goto("/tests/browser/fixtures/xz.html");
  const result = await page.evaluate(async () => {
    const { measureLzip } = await import("/bench/browser/lzip.ts" as string) as typeof import("./lzip.ts");
    return await measureLzip();
  });
  const report = JSON.stringify({ browser: browserName, ...result }, null, 2);
  console.log(report);
  await info.attach("lzip-write.json", { body: report, contentType: "application/json" });
});
