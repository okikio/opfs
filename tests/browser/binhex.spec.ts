import { expect, test } from "@playwright/test";
import type { BinHexWorkerRequest } from "./fixtures/binhex.worker.ts";

test("BinHex verifies exact fork bytes through transferred and shared Worker buffers", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const receipts = await page.evaluate(async () => {
    if (!crossOriginIsolated) throw new Error("BinHex shared transport requires cross-origin isolation.");
    const root = "/crates/core/tests/fixtures/binhex";
    const archive = await (await fetch(`${root}/runs.hqx`)).arrayBuffer();
    const resource = new Uint8Array(await (await fetch(`${root}/runs.resource`)).arrayBuffer()).subarray(11, 510);
    const receipts = [];
    for (const variant of ["typescript", "scalar", "simd"] as const) {
      for (const delivery of variant === "typescript" ? ["raw"] as const : ["raw", "inline", "gzip"] as const) {
        for (const shared of [false, true]) {
          const input = shared ? new SharedArrayBuffer(archive.byteLength) : archive.slice(0);
          if (shared) new Uint8Array(input).set(new Uint8Array(archive));
          const output = shared ? new SharedArrayBuffer(resource.byteLength) : undefined;
          const worker = new Worker("/tests/browser/fixtures/binhex.worker.ts", { type: "module" });
          try {
            const reply = new Promise<{ output?: Uint8Array; shared?: boolean; error?: string }>((resolve, reject) => {
              worker.onmessage = ({ data }) => resolve(data);
              worker.onerror = (event) => reject(new Error(event.message || "BinHex Worker failed to load."));
            });
            const request: BinHexWorkerRequest = { input, variant, delivery, ...(output ? { shared: output } : {}) };
            worker.postMessage(request, shared ? [] : [input as ArrayBuffer]);
            const received = await reply;
            if (received.error) throw new Error(received.error);
            const bytes = output ? new Uint8Array(output) : received.output!;
            receipts.push({
              detached: input.byteLength === 0,
              shared,
              correct: bytes.length === resource.length && bytes.every((byte, at) => byte === resource[at]),
            });
          } finally {
            worker.terminate();
          }
        }
      }
    }
    return receipts;
  });
  expect(receipts).toHaveLength(14);
  for (const receipt of receipts) expect(receipt).toEqual({ ...receipt, detached: !receipt.shared, correct: true });
});
