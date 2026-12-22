import { expect, test } from "@playwright/test";

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`mixed LZ4 reuses Worker lanes after an oversized legacy literal with ${variant} ${delivery} Wasm`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const results = await page.evaluate(async ({ variant, delivery }) => {
        const { createParallelLz4SequenceDecoder } = await import(
          "/src/codec/lz4/mod.ts" as string
        ) as typeof import("../../src/codec/lz4/mod.ts");
        const {
          compileEmbeddedSharedWasm,
          compileSharedWasm,
          createSharedLz4SequenceDecoder,
          createSharedParallelLz4SequenceDecoder,
        } = await import("/src/native/shared.ts" as string) as typeof import("../../src/native/shared.ts");
        const length = 4 * 1024 * 1024 + 1;
        const extension = Math.floor((length - 15) / 255) + 1;
        const packed = new Uint8Array(1 + extension + length);
        packed[0] = 0xf0;
        packed.fill(255, 1, extension);
        packed[extension] = (length - 15) % 255;
        packed.fill(97, extension + 1);
        const legacy = Uint8Array.of(2, 33, 76, 24, 0, 0, 0, 0);
        new DataView(legacy.buffer).setUint32(4, packed.byteLength, true);
        const modern = Uint8Array.of(4, 34, 77, 24, 96, 64, 130, 2, 0, 0, 0, 16, 98, 0, 0, 0, 0);
        const wire = new Blob([legacy, packed, modern]);
        const file = variant === "scalar" ? "opfs.wasm" : "opfs-simd.wasm";
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/${file}`))
          : await compileEmbeddedSharedWasm(variant, delivery);
        const results = [];
        for (
          const mode of [
            "ts-transfer",
            "ts-shared",
            "wasm-transfer",
            "wasm-shared",
            "wasm-memory",
            "wasm-session",
          ] as const
        ) {
          let opened = 0;
          const createWorker = () => {
            opened++;
            const path = mode === "wasm-session"
              ? "shared-lz4.worker.ts"
              : mode === "wasm-memory"
              ? "shared-lz4-block.worker.ts"
              : mode.startsWith("wasm-")
              ? `lz4-block.worker.ts?variant=${variant}&delivery=${delivery}`
              : "lz4-block.worker.ts";
            return new Worker(`/tests/browser/fixtures/${path}`, { type: "module" });
          };
          const options = { allowLegacy: true, maxInputChunkBytes: wire.size, maxFrames: 2, workers: 1, createWorker };
          const decoder = mode === "wasm-session"
            ? createSharedLz4SequenceDecoder(wire.stream(), { ...options, module })
            : mode === "wasm-memory"
            ? createSharedParallelLz4SequenceDecoder(wire.stream(), { ...options, module })
            : createParallelLz4SequenceDecoder(wire.stream(), {
              ...options,
              transport: mode.endsWith("-shared") ? "shared" : "transfer",
            });
          const output = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
          const receipt = await decoder.finished;
          results.push({
            mode,
            opened,
            exact: output.length === length + 1 && output[length] === 98 &&
              output.subarray(0, length).every((byte) => byte === 97),
            receipt: { frames: receipt.frames, legacyFrames: receipt.legacyFrames, blocks: receipt.blocks },
          });
        }
        return results;
      }, { variant, delivery });
      expect(results).toEqual(
        ["ts-transfer", "ts-shared", "wasm-transfer", "wasm-shared", "wasm-memory", "wasm-session"].map((mode) => ({
          mode,
          opened: 1,
          exact: true,
          receipt: { frames: 1, legacyFrames: 1, blocks: 2 },
        })),
      );
    });
  }
}

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`legacy LZ4 uses one shared ${variant} ${delivery} Wasm memory per pool`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const result = await page.evaluate(async ({ variant, delivery }) => {
        const { createLegacyLz4Encoder } = await import(
          "/src/codec/lz4/mod.ts" as string
        ) as typeof import("../../src/codec/lz4/mod.ts");
        const {
          compileEmbeddedSharedWasm,
          compileSharedWasm,
          createSharedLegacyLz4Decoder,
          createSharedParallelLegacyLz4Decoder,
          createSharedParallelLegacyLz4Encoder,
        } = await import("/src/native/shared.ts" as string) as typeof import("../../src/native/shared.ts");
        const file = variant === "scalar" ? "opfs.wasm" : "opfs-simd.wasm";
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/${file}`))
          : await compileEmbeddedSharedWasm(variant, delivery);
        const block = 8 * 1024 * 1024;
        const plain = new Uint8Array(2 * block + 5).fill(77);
        let random = 0x2f7ac149;
        for (let index = block; index < plain.length; index++) {
          random ^= random << 13;
          random ^= random >>> 17;
          random ^= random << 5;
          plain[index] = random;
        }
        const source = () => new Blob([plain]).stream();
        const local = createLegacyLz4Encoder(source(), { maxInputChunkBytes: plain.length });
        const expected = new Uint8Array(await new Response(local.stream).arrayBuffer());
        await local.finished;

        type LaneType = {
          memory: WebAssembly.Memory;
          input: number;
          inputCapacity: number;
          output: number;
          outputCapacity: number;
          scratch?: number;
        };
        const lanes: Record<"write" | "block" | "frame", LaneType[]> = { write: [], block: [], frame: [] };
        let retired = 0;
        const worker = (profile: keyof typeof lanes) => {
          const path = profile === "frame" ? "shared-lz4.worker.ts" : `shared-lz4-${profile}.worker.ts`;
          const endpoint = new Worker(`/tests/browser/fixtures/${path}`, { type: "module" });
          return {
            addEventListener: endpoint.addEventListener.bind(endpoint),
            removeEventListener: endpoint.removeEventListener.bind(endpoint),
            postMessage(message: unknown) {
              const { lane } = message as { lane?: LaneType };
              if (lane) lanes[profile].push(lane);
              endpoint.postMessage(message);
            },
            terminate() {
              retired++;
              endpoint.terminate();
            },
          };
        };

        const writer = createSharedParallelLegacyLz4Encoder(source(), {
          module,
          maxInputChunkBytes: plain.length,
          createWorker: () => worker("write"),
        });
        const wire = new Uint8Array(await new Response(writer.stream).arrayBuffer());
        const encoded = await writer.finished;
        const readerOptions = { module, maxInputChunkBytes: wire.length };
        const readers = [
          createSharedParallelLegacyLz4Decoder(new Blob([wire]).stream(), {
            ...readerOptions,
            createWorker: () => worker("block"),
          }),
          createSharedLegacyLz4Decoder(new Blob([wire]).stream(), {
            ...readerOptions,
            createWorker: () => worker("frame"),
          }),
        ];
        const observed = [];
        for (const reader of readers) {
          const output: Uint8Array[] = [];
          for await (const chunk of reader.stream) output.push(chunk);
          const decoded = new Uint8Array(await new Blob(output as Uint8Array<ArrayBuffer>[]).arrayBuffer());
          const receipt = await reader.finished;
          observed.push({
            exact: decoded.length === plain.length && decoded.every((byte, index) => byte === plain[index]),
            owned: output.every((chunk) => chunk.buffer instanceof ArrayBuffer),
            integrity: receipt.integrity,
            blocks: receipt.blocks,
          });
        }

        const writerView = new DataView(wire.buffer);
        const literalLength = writerView.getUint32(8 + writerView.getUint32(4, true), true);
        const disjoint = (entries: LaneType[]) => {
          const spans = entries.flatMap(({ input, inputCapacity, output, outputCapacity, scratch }) => [
            [input, input + inputCapacity],
            [output, output + outputCapacity],
            ...(scratch === undefined ? [] : [[scratch, scratch + 65536]]),
          ]).sort((left, right) => left[0]! - right[0]!);
          return spans.every(([start], index) => index === 0 || start! >= spans[index - 1]![1]!);
        };
        const pools = Object.values(lanes);
        return {
          wire: wire.length === expected.length && wire.every((byte, index) => byte === expected[index]),
          packets: encoded.compressedBlocks,
          observed,
          counts: pools.map((pool) => pool.length),
          oneMemoryPerPool: pools.every((pool) => pool.every((lane) => lane.memory === pool[0]!.memory)),
          distinctPools: new Set(pools.map((pool) => pool[0]!.memory)).size,
          disjoint: pools.every(disjoint),
          oversizedLiteral: literalLength > block && lanes.block.every((lane) => lane.inputCapacity >= literalLength),
          retired,
        };
      }, { variant, delivery });
      expect(result).toEqual({
        wire: true,
        packets: 3,
        observed: Array.from({ length: 2 }, () => ({ exact: true, owned: true, integrity: "not-provided", blocks: 3 })),
        counts: [2, 2, 1],
        oneMemoryPerPool: true,
        distinctPools: 3,
        disjoint: true,
        oversizedLiteral: true,
        retired: 5,
      });
    });
  }
}

test("shared legacy LZ4 retires pending lanes and refuses a block before dispatch", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const result = await page.evaluate(async () => {
    const { createFormatLedger, createLegacyLz4Encoder } = await import(
      "/src/codec/lz4/mod.ts" as string
    ) as typeof import("../../src/codec/lz4/mod.ts");
    const { compileEmbeddedSharedWasm, createSharedParallelLegacyLz4Decoder, createSharedParallelLegacyLz4Encoder } =
      await import("/src/native/shared.ts" as string) as typeof import("../../src/native/shared.ts");
    const module = await compileEmbeddedSharedWasm("scalar");
    const plain = new Uint8Array(8 * 1024 * 1024).fill(77);
    const local = createLegacyLz4Encoder(new Blob([plain]).stream(), { maxInputChunkBytes: plain.length });
    const wire = await new Response(local.stream).arrayBuffer();
    await local.finished;

    let unexpected = 0;
    const ledger = createFormatLedger({ maxDecodedBytes: plain.length - 1 });
    const encoded = new Blob([wire]).stream();
    const denied = createSharedParallelLegacyLz4Decoder(encoded, {
      module,
      ledger,
      maxInputChunkBytes: wire.byteLength,
      createWorker() {
        unexpected++;
        throw new Error("Over-budget legacy block reached a Worker.");
      },
    });
    const deniedReader = denied.stream.getReader();
    let refuses: boolean;
    try {
      // Observe the stream error directly. Response may wrap stream failures in a Fetch error.
      refuses = (await Promise.allSettled([deniedReader.read(), denied.finished])).every(
        (result) => result.status === "rejected" && result.reason.code === "budget-exceeded",
      );
    } finally {
      deniedReader.releaseLock();
    }

    const stopped = [];
    for (const direction of ["write", "block"] as const) {
      const posted = Promise.withResolvers<void>();
      let retired = 0;
      const createWorker = () => {
        const worker = new Worker(`/tests/browser/fixtures/shared-lz4-${direction}.worker.ts?silent`, {
          type: "module",
        });
        return {
          addEventListener: worker.addEventListener.bind(worker),
          removeEventListener: worker.removeEventListener.bind(worker),
          postMessage(message: unknown) {
            worker.postMessage(message);
            posted.resolve();
          },
          terminate() {
            retired++;
            worker.terminate();
          },
        };
      };
      const source = direction === "write" ? new Blob([plain]).stream() : new Blob([wire]).stream();
      const codec = direction === "write"
        ? createSharedParallelLegacyLz4Encoder(source, {
          module,
          createWorker,
          workers: 1,
          maxInputChunkBytes: plain.length,
        })
        : createSharedParallelLegacyLz4Decoder(source, { module, createWorker, workers: 1 });
      const reader = codec.stream.getReader();
      if (direction === "write") await reader.read(); // The legacy magic is emitted before any lane opens.
      const pending = reader.read();
      await posted.promise;
      await reader.cancel();
      stopped.push({
        status: (await codec.finished).status,
        done: (await pending).done,
        retired,
        unlocked: !source.locked,
      });
    }
    return {
      refuses,
      unexpected,
      wrote: ledger.inspect().outputBytes,
      unlocked: !encoded.locked,
      stopped,
    };
  });
  expect(result).toEqual({
    refuses: true,
    unexpected: 0,
    wrote: 0,
    unlocked: true,
    stopped: Array.from({ length: 2 }, () => ({ status: "cancelled", done: true, retired: 1, unlocked: true })),
  });
});
