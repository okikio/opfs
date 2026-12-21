import { env } from "node:process";
import { expect, test } from "@playwright/test";
import type { DeflateWorkerRequest } from "./fixtures/deflate.worker.ts";

const fixtures = { gzip: "dynamic.gzip", deflate: "dynamic.zlib", "deflate-raw": "dynamic.raw" } as const;

test("portable gzip validates two members in one browser stream", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const result = await page.evaluate(async () => {
    const { decompressStream } = await import(
      "/src/codec/native.ts" as string
    ) as typeof import("../../src/codec/native.ts");
    const encoded = new Uint8Array(
      await (await fetch("/crates/core/tests/fixtures/deflate/dynamic.gzip")).arrayBuffer(),
    );
    const input = new Uint8Array(encoded.length * 2);
    input.set(encoded);
    input.set(encoded, encoded.length);
    let at = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at === input.length) return controller.close();
        const end = Math.min(at + 1213, input.length);
        controller.enqueue(input.subarray(at, end));
        at = end;
      },
    }, { highWaterMark: 0 });
    const decoded = new Uint8Array(
      await new Response(decompressStream(source, "gzip", {
        concatenatedGzip: true,
        maxSourceBytes: input.length,
        maxDecodedBytes: 270002,
      })).arrayBuffer(),
    );
    return decoded.length === 270002 && decoded.every((value, at) => value === (((at % 135001) % 7001) * 23) % 251);
  });
  expect(result).toBe(true);
});

for (const format of ["gzip", "deflate", "deflate-raw"] as const) {
  test(`Workers verify ${format} bytes across transfers and shared buffers`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const receipts = await page.evaluate(async ({ format, fixture }) => {
      if (!crossOriginIsolated) throw new Error("Shared transport requires cross-origin isolation.");
      const response = await fetch(`/crates/core/tests/fixtures/deflate/${fixture}`);
      if (!response.ok) throw new Error(`Missing fixture: ${fixture}`);
      const archive = new Uint8Array(await response.arrayBuffer());
      const length = 135001;
      const receipts = [];
      for (const variant of ["typescript", "scalar", "simd"] as const) {
        for (const delivery of variant === "typescript" ? ["raw"] as const : ["raw", "inline", "gzip"] as const) {
          for (const shared of [false, true]) {
            const input = shared ? new SharedArrayBuffer(archive.length) : archive.buffer.slice(0);
            if (shared) new Uint8Array(input).set(archive);
            const output = shared ? new SharedArrayBuffer(length) : undefined;
            const worker = new Worker("/tests/browser/fixtures/deflate.worker.ts", { type: "module" });
            try {
              const reply = new Promise<{ output?: Uint8Array; error?: string }>((resolve, reject) => {
                worker.onmessage = ({ data }) => resolve(data);
                worker.onerror = (event) => reject(new Error(event.message || "DEFLATE Worker failed to load."));
              });
              const request: DeflateWorkerRequest = {
                input,
                variant,
                delivery,
                format,
                length,
                ...(output ? { output } : {}),
              };
              worker.postMessage(request, shared ? [] : [input as ArrayBuffer]);
              const received = await reply;
              if (received.error) throw new Error(received.error);
              const bytes = output ? new Uint8Array(output) : received.output!;
              receipts.push({
                detached: input.byteLength === 0,
                shared,
                correct: bytes.length === length && bytes.every((byte, at) => byte === ((at % 7001) * 23) % 251),
              });
            } finally {
              worker.terminate();
            }
          }
        }
      }
      return receipts;
    }, { format, fixture: fixtures[format] });
    expect(receipts).toHaveLength(14);
    for (const receipt of receipts) expect(receipt).toEqual({ ...receipt, detached: !receipt.shared, correct: true });
  });
}

test("DEFLATE Workers verify private output ranges in one shared Wasm memory", async ({ page }) => {
  test.skip(env.OPFS_TEST_DEFLATE_SHARED !== "1", "Run with the opt-in shared Wasm build.");
  await page.goto("/tests/browser/fixtures/xz.html");
  const receipts = await page.evaluate(async () => {
    const { readShared } = await import(
      "/tests/browser/fixtures/wasm.shared.ts" as string
    ) as typeof import("./fixtures/wasm.shared.ts");
    const root = "/crates/core/tests/fixtures/deflate";
    const load = async (name: string) => {
      const response = await fetch(`${root}/${name}`);
      if (!response.ok) throw new Error(`Missing fixture: ${name}`);
      return new Uint8Array(await response.arrayBuffer());
    };
    const [gzip, zlib, raw] = await Promise.all([load("dynamic.gzip"), load("dynamic.zlib"), load("dynamic.raw")]);
    const corrupt = gzip.slice();
    corrupt[corrupt.length - 8] = corrupt[corrupt.length - 8]! ^ 1;
    const size = 135001;
    const calls = [
      { source: 0, flags: 2, offset: 0, size },
      { source: 1, flags: 1, offset: 0, size },
      { source: 2, flags: 0, offset: 0, size },
      { source: 3, flags: 2, offset: 0, size },
    ];
    const [buffered, streamed] = await Promise.all([
      readShared("deflate", [gzip, zlib, raw, corrupt], calls),
      readShared("deflate-stream", [gzip, zlib, raw, corrupt], calls),
    ]);
    const reference = (bytes: Uint8Array) =>
      bytes.length === size && bytes.every((byte, at) => byte === ((at % 7001) * 23) % 251);
    return buffered.map(({ outputs, statuses, simd }, at) => ({
      statuses,
      simd,
      correct: outputs.slice(0, 3).every(reference) && outputs[3]!.every((byte) => byte === 0xa5),
      streaming: streamed[at]!.statuses,
      streamedBytes: streamed[at]!.outputs.slice(0, 3).every(reference),
    }));
  });
  expect(receipts).toHaveLength(6);
  for (const receipt of receipts) {
    expect(receipt).toEqual({
      statuses: [0, 0, 0, -12],
      simd: true,
      correct: true,
      streaming: [0, 0, 0, -12],
      streamedBytes: true,
    });
  }
});
