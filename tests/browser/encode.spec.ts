import { env } from "node:process";
import { expect, test } from "@playwright/test";
import type { EncodeRequestType } from "./fixtures/encode.worker.ts";

for (const runtime of ["typescript", "scalar", "simd"] as const) {
  test(`${runtime} DEFLATE writes from Workers across transfers and shared buffers`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const receipts = await page.evaluate(async (runtime) => {
      const { zlibDictionaryWrites } = await import(
        "/tests/harness/zlib-dictionary.ts" as string
      ) as typeof import("../harness/zlib-dictionary.ts");
      const response = await fetch("/crates/core/tests/fixtures/deflate/zlib-dictionary-write.tsv");
      if (!response.ok) throw new Error("Missing preset zlib write fixtures.");
      const vector = zlibDictionaryWrites(await response.text()).at(-1)!;
      const ordinary = Uint8Array.from({ length: 32771 }, (_, at) => at % 251);
      const receipts = [];
      for (const delivery of runtime === "typescript" ? ["raw"] as const : ["raw", "inline", "gzip"] as const) {
        for (const profile of ["gzip", "deflate", "deflate-raw", "preset"] as const) {
          const format = profile === "preset" ? "deflate" : profile;
          const bytes = profile === "preset" ? vector.plain : ordinary;
          for (const shared of [false, true]) {
            const input = shared ? new SharedArrayBuffer(bytes.length) : bytes.buffer.slice(0);
            if (shared) new Uint8Array(input).set(bytes);
            const output = shared ? new SharedArrayBuffer(bytes.length + 64) : undefined;
            const worker = new Worker("/tests/browser/fixtures/encode.worker.ts", { type: "module" });
            try {
              const reply = new Promise<{ buffer?: ArrayBuffer; length?: number; error?: string }>(
                (resolve, reject) => {
                  worker.onmessage = ({ data }) => resolve(data);
                  worker.onerror = (event) => reject(new Error(event.message || "DEFLATE encoder Worker failed."));
                },
              );
              const request: EncodeRequestType = {
                input,
                format,
                ...(profile === "preset" ? { dictionary: vector.dictionary } : {}),
                ...(output ? { output } : {}),
                ...(runtime === "typescript" ? {} : { wasm: { variant: runtime, delivery } }),
              };
              worker.postMessage(request, input instanceof ArrayBuffer ? [input] : []);
              const published = await reply;
              if (published.error) throw new Error(published.error);
              const packed = output
                ? new Uint8Array(output, 0, published.length).slice()
                : new Uint8Array(published.buffer!);
              const outputBytes = profile === "preset" ? packed : new Uint8Array(
                await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream(format)))
                  .arrayBuffer(),
              );
              // The writer fixture was checked independently with Python zlib.
              const expected = profile === "preset" ? vector.wire : bytes;
              receipts.push({
                profile,
                shared,
                detached: input.byteLength === 0,
                correct: outputBytes.length === expected.length &&
                  outputBytes.every((byte, index) => byte === expected[index]),
              });
            } finally {
              worker.terminate();
            }
          }
        }
      }
      return receipts;
    }, runtime);
    expect(receipts).toHaveLength(runtime === "typescript" ? 8 : 24);
    for (const receipt of receipts) expect(receipt).toEqual({ ...receipt, detached: !receipt.shared, correct: true });
  });
}

test("DEFLATE writes concurrently into private ranges of one shared Wasm memory", async ({ page }) => {
  test.skip(env.OPFS_TEST_DEFLATE_SHARED !== "1", "Run with the opt-in shared Wasm build.");
  await page.goto("/tests/browser/fixtures/xz.html");
  const receipts = await page.evaluate(async () => {
    const { readShared } = await import(
      "/tests/browser/fixtures/wasm.shared.ts" as string
    ) as typeof import("./fixtures/wasm.shared.ts");
    const expected = Uint8Array.from({ length: 32771 }, (_, index) => index % 251);
    const size = expected.length + 15; // Three stored blocks, with five bytes of header each.
    const calls = [
      { source: 0, offset: 0, size },
      { source: 0, offset: 0, size: size + 6, flags: 1 },
      { source: 0, offset: 0, size: size + 18, flags: 2 },
      { source: 0, offset: 0, size: size - 1 },
    ];
    const [buffered, streamed] = await Promise.all([
      readShared("deflate-write", [expected], calls),
      readShared("deflate-write-stream", [expected], calls.slice(0, 3)),
    ]);
    const formats = ["deflate-raw", "deflate", "gzip"] as const;
    return await Promise.all(buffered.map(async ({ outputs, statuses, simd }, at) => {
      const checks = await Promise.all(formats.map(async (format, index) => {
        const stream = new Blob([outputs[index]!.slice()]).stream().pipeThrough(new DecompressionStream(format));
        const decoded = new Uint8Array(await new Response(stream).arrayBuffer());
        return decoded.length === expected.length && decoded.every((byte, at) => byte === expected[at]);
      }));
      const incremental = streamed[at]!;
      return {
        statuses,
        simd,
        correct: checks.every(Boolean),
        refusedUntouched: outputs[3]!.every((b) => b === 0xa5),
        streamed: incremental.statuses,
        equal: incremental.outputs.every((bytes, index) =>
          bytes.length === outputs[index]!.length && bytes.every((byte, i) => byte === outputs[index]![i])
        ),
      };
    }));
  });
  expect(receipts).toHaveLength(6);
  for (const receipt of receipts) {
    expect(receipt).toEqual({
      statuses: [0, 0, 0, -11],
      simd: true,
      correct: true,
      refusedUntouched: true,
      streamed: [0, 0, 0],
      equal: true,
    });
  }
});

test("fixed DEFLATE writes concurrently into private ranges of one shared Wasm memory", async ({ page }) => {
  test.skip(env.OPFS_TEST_DEFLATE_SHARED !== "1", "Run with the opt-in shared Wasm build.");
  await page.goto("/tests/browser/fixtures/xz.html");
  const receipts = await page.evaluate(async () => {
    const { readShared } = await import(
      "/tests/browser/fixtures/wasm.shared.ts" as string
    ) as typeof import("./fixtures/wasm.shared.ts");
    const { compressStream } = await import("/src/codec/native.ts" as string) as typeof import("#src/codec/native.ts");
    const plain = Uint8Array.from({ length: 32771 }, (_, index) => index % 251);
    const formats = ["deflate-raw", "deflate", "gzip"] as const;
    const wire = await Promise.all(
      formats.map(async (format) =>
        new Uint8Array(
          await new Response(compressStream(new Blob([plain]).stream(), format, {
            portableCompression: "fixed",
          })).arrayBuffer(),
        )
      ),
    );
    const calls = wire.map((bytes, flags) => ({ source: 0, offset: 0, flags, size: bytes.length }));
    const refused = { ...calls[0]!, size: calls[0]!.size - 1 };
    const [buffered, streamed] = await Promise.all([
      readShared("deflate-fixed", [plain], [...calls, refused]),
      readShared("deflate-fixed-stream", [plain], calls),
    ]);
    const equal = (bytes: Uint8Array, at: number) =>
      bytes.length === wire[at]!.length && bytes.every((byte, index) => byte === wire[at]![index]);
    return buffered.map(({ outputs, statuses, simd }, at) => ({
      statuses,
      simd,
      buffered: outputs.slice(0, 3).every(equal),
      untouched: outputs[3]!.every((byte) => byte === 0xa5),
      streamed: streamed[at]!.statuses,
      equal: streamed[at]!.outputs.every(equal),
    }));
  });
  expect(receipts).toHaveLength(6);
  for (const receipt of receipts) {
    expect(receipt).toEqual({
      statuses: [0, 0, 0, -10],
      simd: true,
      buffered: true,
      untouched: true,
      streamed: [0, 0, 0],
      equal: true,
    });
  }
});

test("Workers write preset zlib in one shared Wasm memory", async ({ page }) => {
  test.skip(env.OPFS_TEST_DEFLATE_SHARED !== "1", "Run with the opt-in shared Wasm build.");
  await page.goto("/tests/browser/fixtures/xz.html");
  const receipts = await page.evaluate(async () => {
    const { zlibDictionaryWrites } = await import(
      "/tests/harness/zlib-dictionary.ts" as string
    ) as typeof import("../harness/zlib-dictionary.ts");
    const { prepareZlibDictionary } = await import(
      "/src/codec/zlib.ts" as string
    ) as typeof import("../../src/codec/zlib.ts");
    const { readShared } = await import(
      "/tests/browser/fixtures/wasm.shared.ts" as string
    ) as typeof import("./fixtures/wasm.shared.ts");
    const response = await fetch("/crates/core/tests/fixtures/deflate/zlib-dictionary-write.tsv");
    if (!response.ok) throw new Error("Missing preset zlib write fixtures.");
    const vectors = zlibDictionaryWrites(await response.text()).slice(1);
    const dictionary = prepareZlibDictionary(vectors[0]!.dictionary);
    const calls = vectors.map(({ wire }, source) => ({ source, offset: 0, size: wire.length, dictionary }));
    const results = await readShared("deflate-fixed-stream", vectors.map(({ plain }) => plain), calls);
    return results.map(({ variant, delivery, outputs, statuses, simd }) => ({
      variant,
      delivery,
      statuses,
      simd,
      correct: vectors.every(({ wire }, at) => outputs[at]!.every((value, byte) => value === wire[byte])),
    }));
  });
  expect(receipts).toHaveLength(6);
  for (const receipt of receipts) {
    expect(receipt).toEqual({ ...receipt, statuses: [0, 0, 0], simd: true, correct: true });
  }
});
