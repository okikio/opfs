import { expect, test } from "@playwright/test";

const providers = [
  { variant: "portable", delivery: "typescript" },
  ...["scalar", "simd"].flatMap((variant) => ["raw", "inline", "gzip"].map((delivery) => ({ variant, delivery }))),
];

for (const transport of ["transfer", "shared"] as const) {
  for (const provider of providers) {
    test(`legacy LZ4 Workers round-trip using ${transport} and ${provider.variant} ${provider.delivery}`, async ({ page }) => {
      await page.goto(
        transport === "shared" ? "/tests/browser/fixtures/xz.html" : "/tests/browser/fixtures/index.html",
      );
      const result = await page.evaluate(async ({ transport, variant, delivery }) => {
        const { createLegacyLz4Encoder, createParallelLegacyLz4Decoder, createParallelLegacyLz4Encoder } = await import(
          "/src/codec/lz4/mod.ts" as string
        ) as typeof import("../../src/codec/lz4/mod.ts");
        const blockBytes = 8 * 1024 * 1024;
        const plain = new Uint8Array(2 * blockBytes + 5).fill(77);
        let random = 0x2f7ac149;
        for (let index = blockBytes; index < plain.length; index++) {
          random ^= random << 13;
          random ^= random >>> 17;
          random ^= random << 5;
          plain[index] = random;
        }
        const source = () => new Blob([plain]).stream();
        const local = createLegacyLz4Encoder(source(), { maxInputChunkBytes: plain.length });
        const expected = new Uint8Array(await new Response(local.stream).arrayBuffer());
        await local.finished;
        let encoders = 0;
        let decoders = 0;
        let retired = 0;
        const replies: number[] = [];
        let firstReply: (() => void) | undefined;
        let receivedSecond = false;
        function open(direction: "block" | "write") {
          if (direction === "write") encoders++;
          else decoders++;
          const worker = new Worker(
            `/tests/browser/fixtures/lz4-${direction}.worker.ts?variant=${variant}&delivery=${delivery}`,
            { type: "module" },
          );
          const listeners = new Map<EventListener, EventListener>();
          return {
            postMessage: worker.postMessage.bind(worker),
            addEventListener(name: string, listener: EventListener) {
              if (name !== "message" || direction !== "block") return worker.addEventListener(name, listener);
              const receive = (event: Event) => {
                const { sequence } = (event as MessageEvent<{ sequence: number }>).data;
                const deliver = () => {
                  replies.push(sequence);
                  listener(event);
                };
                // Force the second decode reply to reach the pool before the first.
                if (sequence === 0 && !receivedSecond) {
                  firstReply = deliver;
                  return;
                }
                deliver();
                if (sequence === 1) {
                  receivedSecond = true;
                  firstReply?.();
                  firstReply = undefined;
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
        }
        const input = source();
        const writer = createParallelLegacyLz4Encoder(input, {
          transport,
          maxInputChunkBytes: plain.length,
          createWorker: () => open("write"),
        });
        const wire = new Uint8Array(await new Response(writer.stream).arrayBuffer());
        const encoded = await writer.finished;
        const wireSource = new Blob([wire]).stream();
        const decoder = createParallelLegacyLz4Decoder(wireSource, {
          transport,
          maxInputChunkBytes: wire.length,
          createWorker: () => open("block"),
        });
        const decoded = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
        const receipt = await decoder.finished;
        return {
          wire: wire.length === expected.length && wire.every((byte, index) => byte === expected[index]),
          packedLiteral:
            new DataView(wire.buffer).getUint32(8 + new DataView(wire.buffer).getUint32(4, true), true) > blockBytes,
          exact: decoded.length === plain.length && decoded.every((byte, index) => byte === plain[index]),
          packets: encoded.compressedBlocks,
          blocks: receipt.blocks,
          integrity: receipt.integrity,
          order: replies,
          opened: [encoders, decoders],
          retired,
          unlocked: !input.locked && !wireSource.locked,
        };
      }, { transport, ...provider });
      expect(result).toEqual({
        wire: true,
        packedLiteral: true,
        exact: true,
        packets: 3,
        blocks: 3,
        integrity: "not-provided",
        order: [1, 0, 2],
        opened: [2, 2],
        retired: 4,
        unlocked: true,
      });
    });
  }

  test(`legacy LZ4 cancellation retires a real ${transport} Worker with a pending reply`, async ({ page }) => {
    await page.goto(transport === "shared" ? "/tests/browser/fixtures/xz.html" : "/tests/browser/fixtures/index.html");
    const result = await page.evaluate(async (transport) => {
      const { createParallelLegacyLz4Encoder } = await import(
        "/src/codec/lz4/mod.ts" as string
      ) as typeof import("../../src/codec/lz4/mod.ts");
      const plain = new Uint8Array(8 * 1024 * 1024).fill(77);
      const source = new Blob([plain]).stream();
      const posted = Promise.withResolvers<void>();
      let retired = 0;
      const writer = createParallelLegacyLz4Encoder(source, {
        transport,
        maxInputChunkBytes: plain.length,
        createWorker() {
          const worker = new Worker("/tests/browser/fixtures/lz4-write.worker.ts", { type: "module" });
          return {
            addEventListener: worker.addEventListener.bind(worker),
            removeEventListener: worker.removeEventListener.bind(worker),
            postMessage(message: unknown, options?: StructuredSerializeOptions | Transferable[]) {
              if (Array.isArray(options)) worker.postMessage(message, options);
              else worker.postMessage(message, options);
              posted.resolve();
            },
            terminate() {
              retired++;
              worker.terminate();
            },
          };
        },
      });
      const reader = writer.stream.getReader();
      await reader.read();
      const pending = reader.read();
      await posted.promise;
      await reader.cancel();
      return {
        done: (await pending).done,
        status: (await writer.finished).status,
        retired,
        unlocked: !source.locked,
      };
    }, transport);
    expect(result).toEqual({ done: true, status: "cancelled", retired: 1, unlocked: true });
  });
}
