import { expect, test } from "@playwright/test";

test("legacy LZ4 crosses an 8 MiB block boundary in the browser", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/index.html");
  const result = await page.evaluate(async () => {
    const { createLegacyLz4Decoder, createLegacyLz4Encoder } = await import(
      "/src/codec/lz4/mod.ts" as string
    ) as typeof import("../../src/codec/lz4/mod.ts");
    const { createEmbeddedWasmNative } = await import(
      "/src/native/embedded.ts" as string
    ) as typeof import("../../src/native/embedded.ts");
    const { createRawEmbeddedWasmNative } = await import(
      "/src/native/embedded-raw.ts" as string
    ) as typeof import("../../src/native/embedded-raw.ts");
    const { createWasmNative } = await import(
      "/src/native/wasm.ts" as string
    ) as typeof import("../../src/native/wasm.ts");
    const plain = new Uint8Array(8 * 1024 * 1024 + 17).fill(77);
    const source = new Blob([plain]).stream();
    const writer = createLegacyLz4Encoder(source, { maxInputChunkBytes: plain.length });
    const wire = await new Response(writer.stream).arrayBuffer();
    await writer.finished;
    const observed = [];
    for (const variant of ["scalar", "simd"] as const) {
      for (const delivery of ["file", "inline", "gzip"] as const) {
        const file = variant === "scalar" ? "opfs.wasm" : "opfs-simd.wasm";
        using native = delivery === "file"
          ? await createWasmNative(await fetch(`/src/native/${file}`))
          : delivery === "inline"
          ? await createRawEmbeddedWasmNative(variant)
          : await createEmbeddedWasmNative(variant);
        const writer = createLegacyLz4Encoder(new Blob([plain]).stream(), {
          native,
          encoderBackend: "native",
          maxInputChunkBytes: plain.length,
        });
        const nativeWire = new Uint8Array(await new Response(writer.stream).arrayBuffer());
        await writer.finished;
        const expected = new Uint8Array(wire);
        const reader = createLegacyLz4Decoder(new Blob([nativeWire]).stream(), { native, frameBackend: "native" });
        const decoded = new Uint8Array(await new Response(reader.stream).arrayBuffer());
        observed.push({
          wire: nativeWire.length === expected.length && nativeWire.every((byte, index) => byte === expected[index]),
          exact: decoded.length === plain.length && decoded.every((byte, index) => byte === plain[index]),
          blocks: (await reader.finished).blocks,
          integrity: (await reader.finished).integrity,
        });
      }
    }
    return observed;
  });
  expect(result).toEqual(Array.from({ length: 6 }, () => ({
    wire: true,
    exact: true,
    blocks: 2,
    integrity: "not-provided",
  })));
});

test("the portable writer emits verified LZ4 frames without a host compressor", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/index.html");
  const result = await page.evaluate(async () => {
    const { createLz4Decoder, createLz4Encoder } = await import(
      "/src/codec/lz4/mod.ts" as string
    ) as typeof import("../../src/codec/lz4/mod.ts");
    const plain = Uint8Array.from({ length: 130239 }, (_, index) => index % 37);
    const source = new Blob([plain]).stream();
    const encoded = createLz4Encoder(source, { contentSize: plain.length, maxInputChunkBytes: plain.length });
    const stream = createLz4Decoder(encoded.stream);
    const decoded = new Uint8Array(await new Response(stream.stream).arrayBuffer());
    const writer = await encoded.finished;
    const reader = await stream.finished;
    return {
      exact: decoded.length === plain.length && decoded.every((byte, index) => byte === plain[index]),
      unlocked: !source.locked,
      compressedBlocks: writer.compressedBlocks,
      storedBlocks: writer.storedBlocks,
      verifiedBlocks: reader.verifiedBlocks,
      integrity: reader.integrity,
      smaller: writer.work.outputBytes < plain.length,
    };
  });
  expect(result).toEqual({
    exact: true,
    unlocked: true,
    compressedBlocks: 2,
    storedBlocks: 0,
    verifiedBlocks: 2,
    integrity: "checksum-verified",
    smaller: true,
  });
});

test("the native LZ4 writer agrees across private scalar and SIMD Wasm deliveries", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/index.html");
  const observed = await page.evaluate(async () => {
    const { createLz4Encoder } = await import(
      "/src/codec/lz4/mod.ts" as string
    ) as typeof import("../../src/codec/lz4/mod.ts");
    const { createWasmNative } = await import(
      "/src/native/wasm.ts" as string
    ) as typeof import("../../src/native/wasm.ts");
    const { createRawEmbeddedWasmNative } = await import(
      "/src/native/embedded-raw.ts" as string
    ) as typeof import("../../src/native/embedded-raw.ts");
    const { createEmbeddedWasmNative } = await import(
      "/src/native/embedded.ts" as string
    ) as typeof import("../../src/native/embedded.ts");
    const plain = Uint8Array.from({ length: 135423 }, (_, index) => index % 47);
    const options = { contentSize: plain.length, outputChunkBytes: 17 };
    // Compare request receipts using the same boundaries for both providers.
    const open = () => {
      let offset = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset === plain.length) return controller.close();
          const end = Math.min(offset + 37123, plain.length);
          controller.enqueue(plain.subarray(offset, end));
          offset = end;
        },
      }, { highWaterMark: 0 });
    };
    const portable = createLz4Encoder(open(), options);
    const expected = new Uint8Array(await new Response(portable.stream).arrayBuffer());
    const results = [];
    for (const variant of ["scalar", "simd"] as const) {
      for (const delivery of ["raw", "inline", "gzip"] as const) {
        const file = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
        using native = delivery === "raw"
          ? await createWasmNative(await fetch(`/src/native/${file}`))
          : delivery === "inline"
          ? await createRawEmbeddedWasmNative(variant)
          : await createEmbeddedWasmNative(variant);
        const source = open();
        const encoder = createLz4Encoder(source, { ...options, native, encoderBackend: "native" });
        const actual = new Uint8Array(await new Response(encoder.stream).arrayBuffer());
        results.push({
          variant,
          delivery,
          exact: actual.length === expected.length && actual.every((byte, index) => byte === expected[index]),
          unlocked: !source.locked,
          receipt: await encoder.finished,
        });
      }
    }
    return { results, expected: await portable.finished };
  });
  expect(observed.results).toHaveLength(6);
  for (const actual of observed.results) {
    expect(actual).toMatchObject({ exact: true, unlocked: true, receipt: observed.expected });
  }
});

const writeDeliveries = [
  ["portable", "typescript"],
  ...["scalar", "simd"].flatMap((variant) => ["raw", "inline", "gzip"].map((delivery) => [variant, delivery])),
];
const writeCases = (["transfer", "shared"] as const).flatMap((transport) =>
  writeDeliveries.map(([variant, delivery]) => ({ transport, variant, delivery }))
);

for (const options of writeCases) {
  const { transport, variant, delivery } = options;
  test(`LZ4 write Workers preserve frame bytes with ${variant} ${delivery} ${transport}`, async ({ page }) => {
    await page.goto(transport === "shared" ? "/tests/browser/fixtures/xz.html" : "/tests/browser/fixtures/index.html");
    const observed = await page.evaluate(async ({ transport, variant, delivery }) => {
      const { createLz4Decoder, createLz4Encoder, createParallelLz4Encoder } = await import(
        "/src/codec/lz4/mod.ts" as string
      ) as typeof import("../../src/codec/lz4/mod.ts");
      let random = 0x9fb8a4c3;
      const plain = Uint8Array.from({ length: 3 * 65536 + 15 }, (_, index) => {
        if (index < 65536 || index >= 2 * 65536) return index % 131;
        random ^= random << 13;
        random ^= random >>> 17;
        random ^= random << 5;
        return random;
      });
      const open = () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(plain);
            controller.close();
          },
        });
      const source = open();
      const options = { contentSize: plain.length, maxInputChunkBytes: plain.length, outputChunkBytes: 11 };
      const local = createLz4Encoder(open(), options);
      const expected = new Uint8Array(await new Response(local.stream).arrayBuffer());
      let opened = 0;
      let retired = 0;
      const replies: number[] = [];
      let releaseFirst: (() => void) | undefined;
      let secondSeen = false;
      const writer = createParallelLz4Encoder(source, {
        ...options,
        transport,
        replyTimeoutMs: 8000,
        createWorker() {
          opened++;
          const worker = new Worker(
            `/tests/browser/fixtures/lz4-write.worker.ts?variant=${variant}&delivery=${delivery}`,
            { type: "module" },
          );
          const listeners = new Map<EventListener, EventListener>();
          return {
            postMessage: worker.postMessage.bind(worker),
            addEventListener(name: string, listener: EventListener) {
              if (name !== "message") return worker.addEventListener(name, listener);
              const receive = (event: Event) => {
                const { sequence } = (event as MessageEvent<{ sequence: number }>).data;
                const deliver = () => {
                  replies.push(sequence);
                  listener(event);
                };
                if (sequence === 0 && !secondSeen) {
                  releaseFirst = deliver;
                  return;
                }
                deliver();
                if (sequence === 1) {
                  secondSeen = true;
                  releaseFirst?.();
                  releaseFirst = undefined;
                }
              };
              listeners.set(listener, receive);
              worker.addEventListener(name, receive);
            },
            removeEventListener(name: string, listener: EventListener) {
              worker.removeEventListener(name, listeners.get(listener) ?? listener);
              listeners.delete(listener);
            },
            terminate() {
              retired++;
              worker.terminate();
            },
          };
        },
      });
      const lazy = !source.locked && opened === 0;
      const actual = new Uint8Array(await new Response(writer.stream).arrayBuffer());
      const decoder = createLz4Decoder(new Blob([actual]).stream(), { maxInputChunkBytes: actual.length });
      const decoded = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
      return {
        lazy,
        opened,
        retired,
        firstReplies: replies.slice(0, 2),
        allReplies: replies.sort((a, b) => a - b),
        unlocked: !source.locked,
        exact: actual.length === expected.length && actual.every((byte, index) => byte === expected[index]),
        roundTrip: decoded.length === plain.length && decoded.every((byte, index) => byte === plain[index]),
        integrity: (await decoder.finished).integrity,
        receipt: await writer.finished,
        localReceipt: await local.finished,
      };
    }, options);
    expect(observed).toMatchObject({
      lazy: true,
      opened: 2,
      retired: 2,
      firstReplies: [1, 0],
      allReplies: [0, 1, 2, 3],
      unlocked: true,
      exact: true,
      roundTrip: true,
      integrity: "checksum-verified",
      receipt: observed.localReceipt,
    });
  });
}

const dictionaryWriters = [
  { variant: "portable", delivery: "portable" },
  ...(["scalar", "simd"] as const).flatMap((variant) =>
    (["raw", "inline", "gzip"] as const).map((delivery) => ({ variant, delivery }))
  ),
] as const;
for (const { variant, delivery } of dictionaryWriters) {
  for (const transport of ["transfer", "shared"] as const) {
    for (const blockMode of ["independent", "linked"] as const) {
      test(`LZ4 ${variant} ${delivery} Workers write ${blockMode} preset history through ${transport} lanes`, async ({ page }) => {
        await page.goto("/tests/browser/fixtures/xz.html");
        const result = await page.evaluate(async ({ transport, variant, delivery, blockMode }) => {
          const { createLz4Decoder, createLz4Encoder, createParallelLz4Encoder } = await import(
            "/src/codec/lz4/mod.ts" as string
          ) as typeof import("../../src/codec/lz4/mod.ts");
          const corpus: typeof import("../fixtures/lz4/dictionary.json")["default"] = await (
            await fetch("/tests/fixtures/lz4/dictionary.json")
          ).json();
          const decode = (value: string) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
          const { linkedWritePlain } = await import(
            "/tests/harness/lz4-linked-write.ts" as string
          ) as typeof import("../harness/lz4-linked-write.ts");
          const sample = decode(corpus.plain);
          const plain = blockMode === "linked"
            ? linkedWritePlain()
            : Uint8Array.from({ length: 4 * 65536 + 900 }, (_, i) => sample[i % sample.length]!);
          const dictionary = blockMode === "linked" ? plain.slice(3, 515) : decode(corpus.dictionary);
          const options = {
            blockMode,
            dictionary: { bytes: dictionary, id: corpus.id },
            contentSize: plain.length,
            maxInputChunkBytes: plain.length,
          };
          const expected = createLz4Encoder(new Blob([plain]).stream(), options);
          const baseline = new Uint8Array(await new Response(expected.stream).arrayBuffer());
          const sent: number[] = [];
          let retired = 0;
          const writer = createParallelLz4Encoder(new Blob([plain]).stream(), {
            ...options,
            transport,
            workers: 2,
            createWorker() {
              const worker = new Worker(
                `/tests/browser/fixtures/lz4-write.worker.ts?variant=${variant}&delivery=${delivery}`,
                { type: "module" },
              );
              return {
                addEventListener: worker.addEventListener.bind(worker),
                removeEventListener: worker.removeEventListener.bind(worker),
                postMessage(message, transfer) {
                  const job = message as { history?: Uint8Array };
                  if (job.history) sent.push(job.history.length);
                  worker.postMessage(message, transfer ?? []);
                },
                terminate() {
                  retired++;
                  worker.terminate();
                },
              };
            },
          });
          const wire = new Uint8Array(await new Response(writer.stream).arrayBuffer());
          const reader = createLz4Decoder(new Blob([wire]).stream(), {
            dictionary: () => dictionary,
            maxInputChunkBytes: wire.length,
          });
          const restored = new Uint8Array(await new Response(reader.stream).arrayBuffer());
          const receipt = await reader.finished;
          return {
            id: receipt.header?.dictionaryId,
            independent: receipt.header?.independent,
            expectedId: corpus.id,
            retired,
            sent,
            historyLength: dictionary.length,
            wireParity: wire.length === baseline.length && wire.every((byte, i) => byte === baseline[i]),
            exact: restored.length === plain.length && restored.every((byte, i) => byte === plain[i]),
            blocks: (await writer.finished).compressedBlocks,
          };
        }, { transport, variant, delivery, blockMode });
        expect(result).toMatchObject({
          id: result.expectedId,
          retired: 2,
          independent: blockMode === "independent",
          sent: blockMode === "linked"
            ? [result.historyLength, 65536, 65536, 65536, 65536]
            : [result.historyLength, result.historyLength],
          wireParity: true,
          exact: true,
          blocks: 5,
        });
      });
    }
  }
}
