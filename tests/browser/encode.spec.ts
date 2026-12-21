import { expect, test } from "@playwright/test";
import type { EncodeRequestType } from "./fixtures/encode.worker.ts";

test("portable DEFLATE writes from Workers across transfers and shared buffers", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const receipts = await page.evaluate(async () => {
    const bytes = Uint8Array.from({ length: 32771 }, (_, at) => at % 251);
    const receipts = [];
    for (const format of ["gzip", "deflate", "deflate-raw"] as const) {
      for (const shared of [false, true]) {
        const input = shared ? new SharedArrayBuffer(bytes.length) : bytes.buffer.slice(0);
        if (shared) new Uint8Array(input).set(bytes);
        const output = shared ? new SharedArrayBuffer(bytes.length + 64) : undefined;
        const worker = new Worker("/tests/browser/fixtures/encode.worker.ts", { type: "module" });
        try {
          const reply = new Promise<{ buffer?: ArrayBuffer; length?: number; error?: string }>((resolve, reject) => {
            worker.onmessage = ({ data }) => resolve(data);
            worker.onerror = (event) => reject(new Error(event.message || "DEFLATE encoder Worker failed."));
          });
          const request: EncodeRequestType = { input, format, ...(output ? { output } : {}) };
          worker.postMessage(request, input instanceof ArrayBuffer ? [input] : []);
          const published = await reply;
          if (published.error) throw new Error(published.error);
          const packed = output
            ? new Uint8Array(output, 0, published.length).slice()
            : new Uint8Array(published.buffer!);
          const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream(format));
          const decoded = new Uint8Array(await new Response(stream).arrayBuffer());
          receipts.push({
            format,
            shared,
            detached: input.byteLength === 0,
            correct: decoded.length === bytes.length && decoded.every((byte, index) => byte === bytes[index]),
          });
        } finally {
          worker.terminate();
        }
      }
    }
    return receipts;
  });
  expect(receipts).toHaveLength(6);
  for (const receipt of receipts) expect(receipt).toEqual({ ...receipt, detached: !receipt.shared, correct: true });
});
