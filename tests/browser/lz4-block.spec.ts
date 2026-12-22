import { expect, test } from "@playwright/test";

for (
  const [variant, delivery] of [
    ["portable", "typescript"],
    ...["scalar", "simd"].flatMap((variant) => ["raw", "inline", "gzip"].map((delivery) => [variant, delivery])),
  ]
) {
  test(`parallel LZ4 preserves frame order with ${variant} ${delivery} Workers`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/index.html");
    const result = await page.evaluate(async ({ variant, delivery }) => {
      const { createParallelLz4Decoder } = await import(
        "/src/codec/lz4/mod.ts" as string
      ) as typeof import("../../src/codec/lz4/mod.ts");
      const response = await fetch("/tests/fixtures/lz4/parallel.json");
      if (!response.ok) throw new Error("Missing independent LZ4 fixture.");
      const fixture = await response.json() as typeof import("../fixtures/lz4/parallel.json");
      const wire = Uint8Array.from(atob(fixture.wire), (byte) => byte.charCodeAt(0));
      let opened = 0;
      let retired = 0;
      let detached = 0;
      const order: number[] = [];
      let delayed: (() => void) | undefined;
      let laterReady = false;
      const source = new Blob([wire]).stream();
      const decoded = createParallelLz4Decoder(source, {
        outputChunkBytes: 1871,
        replyTimeoutMs: 8000,
        createWorker() {
          opened++;
          const worker = new Worker(
            `/tests/browser/fixtures/lz4-block.worker.ts?variant=${variant}&delivery=${delivery}`,
            { type: "module" },
          );
          const listeners = new Map<EventListener, EventListener>();
          return {
            postMessage(message: unknown, options?: Transferable[] | StructuredSerializeOptions) {
              const transfer = Array.isArray(options) ? options : options?.transfer;
              const buffer = (message as { bytes: Uint8Array }).bytes.buffer;
              worker.postMessage(message, transfer ?? []);
              if (buffer.byteLength === 0) detached++;
            },
            addEventListener(name: string, listener: EventListener) {
              if (name !== "message") {
                worker.addEventListener(name, listener);
                return;
              }
              const receive = (event: Event) => {
                const { sequence } = (event as MessageEvent<{ sequence: number }>).data;
                const release = () => {
                  order.push(sequence);
                  listener(event);
                };
                if (sequence === 0 && !laterReady) {
                  delayed = release;
                  return;
                }
                release();
                if (sequence === 1) {
                  laterReady = true;
                  delayed?.();
                  delayed = undefined;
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
      const lazy = opened === 0 && !source.locked;
      const bytes = await new Response(decoded.stream).arrayBuffer();
      const { integrity, blocks, verifiedBlocks, work } = await decoded.finished;
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
      return {
        opened,
        retired,
        detached,
        order,
        lazy,
        unlocked: !source.locked,
        originalOwned: wire.byteLength > 0,
        verified: fixture.decoded === bytes.byteLength && fixture.sha256 === hash,
        integrity,
        blocks,
        verifiedBlocks,
        decodedBytes: work.decodedBytes,
        outputBytes: work.outputBytes,
        expected: fixture.decoded,
      };
    }, { variant, delivery });
    expect(result).toEqual({
      opened: 2,
      retired: 2,
      detached: 3,
      order: [1, 0, 2],
      lazy: true,
      unlocked: true,
      originalOwned: true,
      verified: true,
      integrity: "checksum-verified",
      blocks: 3,
      verifiedBlocks: 3,
      decodedBytes: result.expected,
      outputBytes: result.expected,
      expected: result.expected,
    });
  });
}
