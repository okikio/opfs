import { expect, test } from "@playwright/test";

test("XZ Workers read verified ranges with clone, transfer, strings and shared buffers", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const results = await page.evaluate(async () => {
    if (!crossOriginIsolated) throw new Error("XZ SharedArrayBuffer test requires an isolated document.");
    const input = await (await fetch("/crates/core/tests/fixtures/xz.xz")).arrayBuffer();
    const cases = ["clone", "transfer", "shared", "base64"] as const;
    const encoded = btoa(Array.from(new Uint8Array(input), (byte) => String.fromCharCode(byte)).join(""));
    const variants = ["typescript", "scalar", "simd"] as const;
    const results: { length: number; simd: boolean; correct: boolean; bridges: boolean }[] = [];
    for (const variant of variants) {
      for (const artifact of variant === "typescript" ? ["file"] : ["file", "raw", "gzip"]) {
        for (const mode of cases) {
          // Separate workers decode adjacent ranges concurrently. They own their own Wasm instances.
          const ranges = [[4000, 4096], [4096, 8600]] as const;
          const resultsForWorkers = await Promise.all(ranges.map(async ([offset, end]) => {
            const length = end - offset;
            const shared = mode === "shared";
            const source = shared ? new SharedArrayBuffer(input.byteLength) : input.slice(0);
            new Uint8Array(source).set(new Uint8Array(input));
            const output = shared ? new SharedArrayBuffer(length) : undefined;
            const ready = shared ? new SharedArrayBuffer(4) : undefined;
            const worker = new Worker("/tests/browser/fixtures/xz.worker.ts", { type: "module" });
            try {
              const reply = new Promise<{ output?: Uint8Array; simd: boolean; error?: string }>((resolve, reject) => {
                worker.onmessage = ({ data }) => resolve(data);
                worker.onerror = (event) => reject(new Error(event.message || "XZ worker module failed to load."));
              });
              const transfer = mode === "transfer";
              worker.postMessage(
                {
                  input: mode === "base64" ? encoded : source,
                  output,
                  ready,
                  transfer,
                  variant,
                  artifact,
                  offset,
                  length,
                },
                transfer ? [source as ArrayBuffer] : [],
              );
              const detached = source.byteLength === 0;
              const received = await reply;
              if (received.error) throw new Error(received.error);
              const bytes = output ? new Uint8Array(output) : received.output!;
              return {
                length: bytes.length,
                simd: received.simd === (variant === "simd"),
                correct: bytes.every((byte, index) => {
                  const at = offset + index;
                  return byte === (at * 71 + Math.floor(at / 256)) % 256;
                }),
                bridges: detached === transfer && (!ready || Atomics.load(new Int32Array(ready), 0) === 1),
              };
            } finally {
              worker.terminate();
            }
          }));
          results.push(...resultsForWorkers);
        }
      }
    }
    return results;
  });
  expect(results).toHaveLength(56);
  for (let index = 0; index < results.length; index++) {
    expect(results[index]).toEqual({ length: index % 2 === 0 ? 96 : 4504, simd: true, correct: true, bridges: true });
  }
});
