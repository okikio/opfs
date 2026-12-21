import { expect, test } from "@playwright/test";

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`${variant} ${delivery} Wasm Workers prepare one ordered fixed stream`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const receipts = await page.evaluate(async ({ variant, delivery }) => {
        const { encodeDeflateParallel } = await import(
          "/src/codec/parallel.ts" as string
        ) as typeof import("../../src/codec/parallel.ts");
        const { encodeDeflate } = await import(
          "/src/codec/encode.ts" as string
        ) as typeof import("../../src/codec/encode.ts");
        const long = new Uint8Array(640 * 1024 + 23);
        let seed = 0x13579bdf;
        for (let index = 0; index < long.length; index++) {
          seed ^= seed << 13;
          seed ^= seed >>> 17;
          seed ^= seed << 5;
          long[index] = Math.floor(index / 16384) % 3 === 0 ? seed : index % 251;
        }
        const checks = [];
        for (const format of ["deflate-raw", "deflate", "gzip"] as const) {
          // An exact, full batch boundary still requires a terminal empty fixed block.
          const source = format === "deflate-raw" ? long.subarray(0, 2 * 8 * 16384) : long;
          const serial = new Uint8Array(
            await new Response(new Blob([source]).stream().pipeThrough(encodeDeflate(format)))
              .arrayBuffer(),
          );
          for (const memory of ["transfer", "shared"] as const) {
            let opened = 0;
            let retired = 0;
            const seen: number[] = [];
            const options = {
              workers: 2,
              memory,
              maxOutputBytes: serial.length,
              createWorker() {
                opened++;
                const worker = new Worker(
                  `/tests/browser/fixtures/parallel.worker.ts?variant=${variant}&delivery=${delivery}`,
                  { type: "module" },
                );
                worker.addEventListener("message", ({ data }) => seen.push(data.blocks?.length ?? -1));
                return {
                  addEventListener: worker.addEventListener.bind(worker),
                  removeEventListener: worker.removeEventListener.bind(worker),
                  postMessage: worker.postMessage.bind(worker),
                  terminate() {
                    retired++;
                    worker.terminate();
                  },
                };
              },
            };
            const actual = await encodeDeflateParallel(source, format, options);
            const input = new Blob([actual]).stream().pipeThrough(new DecompressionStream(format));
            const decoded = new Uint8Array(await new Response(input).arrayBuffer());
            let refused = false;
            try {
              await encodeDeflateParallel(source, format, { ...options, maxOutputBytes: serial.length - 1 });
            } catch (error) {
              refused = /exceeds its admitted/.test(String(error));
            }
            checks.push({
              refused,
              wire: actual.length === serial.length && actual.every((byte, index) => byte === serial[index]),
              decoded: decoded.length === source.length && decoded.every((byte, index) => byte === source[index]),
              opened,
              retired,
              hasFullAndFinal: seen.includes(8) && seen.includes(1),
            });
          }
        }
        return checks;
      }, { variant, delivery });
      expect(receipts).toHaveLength(6);
      for (const receipt of receipts) {
        expect(receipt).toEqual({
          refused: true,
          wire: true,
          decoded: true,
          opened: 4,
          retired: 4,
          hasFullAndFinal: true,
        });
      }
    });
  }
}

test("detaching a Wasm Worker service disposes a backend that finishes loading after close", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const observed = await page.evaluate(async () => {
    const { serveDeflateWorker } = await import(
      "/src/codec/parallel.ts" as string
    ) as typeof import("../../src/codec/parallel.ts");
    const { createWasmNative } = await import(
      "/src/native/wasm.ts" as string
    ) as typeof import("../../src/native/wasm.ts");
    const native = await createWasmNative(await fetch("/src/native/opfs.wasm"));
    const channel = new MessageChannel();
    const started = Promise.withResolvers<void>();
    const loaded = Promise.withResolvers<typeof native>();
    let disposed = 0;
    let published = 0;
    const stop = serveDeflateWorker({
      addEventListener: channel.port1.addEventListener.bind(channel.port1),
      removeEventListener: channel.port1.removeEventListener.bind(channel.port1),
      postMessage() {
        published++;
      },
    }, {
      loadWasm() {
        started.resolve();
        return loaded.promise;
      },
    });
    channel.port1.start();
    try {
      channel.port2.postMessage({ job: 0, input: new ArrayBuffer(0), offset: 0, length: 0, final: true });
      await started.promise;
      const closing = stop();
      const same = closing === stop();
      loaded.resolve({
        ...native,
        [Symbol.dispose]() {
          disposed++;
          native[Symbol.dispose]();
        },
      });
      await closing;
      return { same, disposed, published };
    } finally {
      channel.port1.close();
      channel.port2.close();
    }
  });
  expect(observed).toEqual({ same: true, disposed: 1, published: 0 });
});
