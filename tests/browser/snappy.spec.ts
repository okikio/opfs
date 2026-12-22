import { expect, test } from "@playwright/test";
import type { SnappyWorkerRequestType } from "./fixtures/snappy.worker.ts";

test("portable Snappy verifies independent chunk bytes in a browser", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const observed = await page.evaluate(async () => {
    const { readSnappy } = await import(
      "/src/archive/snappy.ts" as string
    ) as typeof import("../../src/archive/snappy.ts");
    const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
    const response = await fetch("/crates/core/tests/fixtures/snappy/libsnappy.sz");
    if (!response.ok) throw new Error("Missing Snappy fixture.");
    const wire = new Uint8Array(await response.arrayBuffer());
    const stream = readSnappy(createByteSource(wire), { maxDecodedBytes: 65545, maxOutputBytes: 65545 });
    const chunks: Uint8Array[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    const [first, second, empty] = chunks;
    if (!first || !second || !empty) throw new Error("Snappy returned an incomplete chunk sequence.");

    wire[3119] = wire[3119]! ^ 1;
    const damaged = readSnappy(createByteSource(wire));
    await damaged.next();
    let refused = false;
    try {
      await damaged.next();
    } catch (error) {
      refused = error instanceof Error && error.message.includes("CRC32C");
    }
    const pattern = new TextEncoder().encode("opfs");
    return {
      compressed: first.length === 65536 && first.every((byte, at) => byte === pattern[at % 4]),
      stored: new TextDecoder().decode(second),
      empty: empty.byteLength,
      complete: chunks.length === 3,
      refused,
    };
  });
  expect(observed).toEqual({ compressed: true, stored: "123456789", empty: 0, complete: true, refused: true });
});

test("Snappy Worker chunks match across transferred and shared input", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const observed = await page.evaluate(async () => {
    const fixture = await fetch("/crates/core/tests/fixtures/snappy/libsnappy.sz");
    const wire = new Uint8Array(await fixture.arrayBuffer());
    const decoded = new TextEncoder().encode("opfs");
    const receipts = [];
    for (const variant of ["typescript", "scalar", "simd"] as const) {
      for (const delivery of variant === "typescript" ? ["file"] as const : ["file", "inline", "gzip"] as const) {
        for (const shared of [false, true]) {
          const input = shared ? new SharedArrayBuffer(wire.length) : new ArrayBuffer(wire.length);
          new Uint8Array(input).set(wire);
          const worker = new Worker("/tests/browser/fixtures/snappy.worker.ts", { type: "module" });
          try {
            const reply = new Promise<Uint8Array[]>((resolve, reject) => {
              worker.onmessage = ({ data }) => {
                if (data.error) reject(new Error(data.error));
                else resolve(data.chunks);
              };
              worker.onerror = (error) => reject(new Error(error.message || "Snappy Worker failed."));
            });
            worker.postMessage(
              { input, variant, delivery } satisfies SnappyWorkerRequestType,
              shared ? [] : [input as ArrayBuffer],
            );
            const chunks = await reply;
            const [compressed, stored, empty] = chunks;
            receipts.push({
              count: chunks.length,
              correct: compressed?.length === 65536 && compressed.every((byte, at) => byte === decoded[at % 4]),
              stored: new TextDecoder().decode(stored),
              empty: empty?.length,
              owned: chunks.every(({ buffer }) => buffer instanceof ArrayBuffer),
              inputAvailable: input.byteLength === wire.length,
              shared,
            });
          } finally {
            worker.terminate();
          }
        }
      }
    }
    return receipts;
  });
  expect(observed).toHaveLength(14);
  for (const receipt of observed) {
    expect(receipt).toEqual({
      count: 3,
      correct: true,
      stored: "123456789",
      empty: 0,
      owned: true,
      inputAvailable: receipt.shared,
      shared: receipt.shared,
    });
  }
});

test("portable Snappy writes owned compressed and stored packets in a browser", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const result = await page.evaluate(async () => {
    const { readSnappy, writeSnappy } = await import(
      "/src/archive/snappy.ts" as string
    ) as typeof import("../../src/archive/snappy.ts");
    const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
    const original = new Uint8Array(65545).fill(97);
    original.set(new TextEncoder().encode("123456789"), 65536);
    const packets = await Array.fromAsync(writeSnappy(createByteSource(original)));
    const wire = new Uint8Array(await new Blob(packets).arrayBuffer());
    const chunks = await Array.fromAsync(readSnappy(createByteSource(wire)));
    const bytes = new Uint8Array(await new Blob(chunks.map((chunk) => new Uint8Array(chunk))).arrayBuffer());
    return {
      kinds: packets.map((packet) => packet[0]),
      owned: packets.every((packet) => packet.buffer instanceof ArrayBuffer),
      equal: bytes.length === original.length && bytes.every((byte, index) => byte === original[index]),
    };
  });
  expect(result).toEqual({ kinds: [255, 0, 1], owned: true, equal: true });
});

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["file", "inline", "gzip"] as const) {
    test(`Snappy writes matching owned packets through ${delivery} ${variant} Wasm`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const observed = await page.evaluate(async ({ variant, delivery }) => {
        const { writeSnappy } = await import(
          "/src/archive/snappy.ts" as string
        ) as typeof import("../../src/archive/snappy.ts");
        const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
        const { createWasmNative } = await import(
          "/src/native/wasm.ts" as string
        ) as typeof import("../../src/native/wasm.ts");
        const { createEmbeddedWasmNative } = await import(
          "/src/native/embedded.ts" as string
        ) as typeof import("../../src/native/embedded.ts");
        const { createRawEmbeddedWasmNative } = await import(
          "/src/native/embedded-raw.ts" as string
        ) as typeof import("../../src/native/embedded-raw.ts");

        using native = delivery === "gzip"
          ? await createEmbeddedWasmNative(variant)
          : delivery === "inline"
          ? await createRawEmbeddedWasmNative(variant)
          : await createWasmNative(
            await fetch(variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm"),
          );
        const write = native.writeSnappyChunk;
        if (!write) throw new Error("Missing Wasm writer.");
        const input = new Uint8Array(65545).fill(97);
        input.set(new TextEncoder().encode("123456789"), 65536);
        const source = createByteSource(input);
        const expected = await Array.fromAsync(writeSnappy(source));
        let calls = 0;
        const packets = await Array.fromAsync(writeSnappy(source, {
          native: {
            writeSnappyChunk(strategy, bytes) {
              calls += 1;
              return write(strategy, bytes);
            },
          },
        }));
        return {
          calls,
          kinds: packets.map((packet) => packet[0]),
          owned: packets.every((packet) => packet.buffer instanceof ArrayBuffer),
          match: packets.length === expected.length && packets.every((packet, index) => {
            const wanted = expected[index]!;
            return packet.length === wanted.length && packet.every((byte, at) => byte === wanted[at]);
          }),
        };
      }, { variant, delivery });
      expect(observed).toEqual({ calls: 2, kinds: [255, 0, 1], owned: true, match: true });
    });
  }
}
