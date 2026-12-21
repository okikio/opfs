import { expect, test } from "@playwright/test";

const variants = ["scalar", "simd"] as const;
const deliveries = ["raw", "inline", "gzip"] as const;
const configurations = [
  { runtime: "typescript", memory: "transfer", variant: "scalar", delivery: "raw" },
  { runtime: "typescript", memory: "shared", variant: "scalar", delivery: "raw" },
  ...variants.flatMap((variant) =>
    deliveries.flatMap((delivery) => [
      { runtime: "wasm", memory: "transfer" as const, variant, delivery },
      { runtime: "wasm", memory: "shared" as const, variant, delivery },
      { runtime: "wasm", memory: "wasm-shared" as const, variant, delivery },
    ])
  ),
] as const;

for (const configuration of configurations) {
  const { runtime, memory, variant, delivery } = configuration;
  test(`streams fixed DEFLATE with ${runtime} ${memory} ${variant} ${delivery}`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const checks = await page.evaluate(async ({ runtime, memory, variant, delivery }) => {
      const { compressStream, decompressStream } = await import(
        "/src/codec/native.ts" as string
      ) as typeof import("../../src/codec/native.ts");
      const { encodeDeflateParallel } = await import(
        "/src/codec/parallel.ts" as string
      ) as typeof import("../../src/codec/parallel.ts");
      const { compileEmbeddedSharedWasm, compileSharedWasm } = await import(
        "/src/native/shared.ts" as string
      ) as typeof import("../../src/native/shared.ts");
      const module = memory !== "wasm-shared" ? undefined : delivery === "raw"
        ? await compileSharedWasm(
          await fetch(`/src/native/shared/${variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm"}`),
        )
        : await compileEmbeddedSharedWasm(variant, delivery);
      const query = runtime === "wasm" && memory !== "wasm-shared" ? `?variant=${variant}&delivery=${delivery}` : "";
      const bytes = new Uint8Array(640 * 1024 + 19);
      let seed = 0x1357_9bdf;
      for (let i = 0; i < bytes.length; i++) {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        bytes[i] = Math.floor(i / 16384) % 3 === 0 ? seed : i % 251;
      }
      const dictionary = Uint8Array.from({ length: 40003 }, (_, at) => ((at * 73) ^ (at >>> 6)) & 255);
      const results = [];
      for (const profile of ["deflate-raw", "deflate", "gzip", "preset"] as const) {
        const format = profile === "preset" ? "deflate" : profile;
        const preset = profile === "preset" ? dictionary : undefined;
        if (preset) bytes.set(preset.subarray(-900), 0);
        // Four exact batches exercise the final empty block after multiple full waves.
        const input = format === "deflate-raw" ? bytes.subarray(0, 4 * 128 * 1024) : bytes;
        const expected = preset
          ? new Uint8Array(
            await new Response(compressStream(new Blob([input]).stream(), format, {
              zlibDictionary: preset,
              maxChunkBytes: input.length,
            })).arrayBuffer(),
          )
          : await encodeDeflateParallel(input, format);
        let acquired = 0;
        let chunks = 0;
        let opened = 0;
        let stopped = 0;
        let posted = 0;
        let seeded = 0;
        const source = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (acquired === input.length) {
              controller.close();
              return;
            }
            const step = [17111, 311, 33007][chunks++ % 3]!;
            const end = Math.min(input.length, acquired + step);
            controller.enqueue(input.subarray(acquired, end));
            acquired = end;
          },
        }, { highWaterMark: 0 });
        const out = compressStream(source, format, {
          maxOutputBytes: expected.length,
          ...(preset ? { zlibDictionary: preset.slice() } : {}),
          outputChunkBytes: 1801,
          parallelDeflate: {
            memory,
            ...(module ? { sharedWasm: module } : {}),
            workers: 2,
            createWorker() {
              opened++;
              const worker = new Worker(`/tests/browser/fixtures/parallel.worker.ts${query}`, { type: "module" });
              return {
                addEventListener: worker.addEventListener.bind(worker),
                removeEventListener: worker.removeEventListener.bind(worker),
                postMessage(message, transfer?: Transferable[] | StructuredSerializeOptions) {
                  posted++;
                  const batch = message as {
                    job: number;
                    history?: Uint8Array;
                    lane?: { history?: { length: number } };
                  };
                  const history = batch.history ?? batch.lane?.history;
                  if (history) {
                    if (batch.job !== 0 || history.length !== 32768) {
                      throw new Error("Invalid preset history publication.");
                    }
                    seeded++;
                  }
                  worker.postMessage(message, Array.isArray(transfer) ? { transfer } : transfer);
                },
                terminate() {
                  stopped++;
                  worker.terminate();
                },
              };
            },
          },
        });
        const reader = out.getReader();
        const lazy = acquired === 0 && opened === 0;
        const records: Uint8Array[] = [];
        const first = await reader.read();
        if (first.value) records.push(first.value);
        const prefixHasBackpressure = format === "deflate-raw"
          ? acquired < input.length && posted === 2
          : acquired < 2 * 128 * 1024 && posted === 0;
        for (let next = await reader.read(); !next.done; next = await reader.read()) records.push(next.value);
        reader.releaseLock();
        const wire = new Uint8Array(records.reduce((sum, value) => sum + value.length, 0));
        let at = 0;
        for (const record of records) {
          wire.set(record, at);
          at += record.length;
        }
        const packed = new Blob([wire]).stream();
        const plainStream = preset
          ? decompressStream(packed, "deflate", { zlibDictionary: preset, maxChunkBytes: wire.length })
          : packed.pipeThrough(new DecompressionStream(format));
        const plain = new Uint8Array(await new Response(plainStream).arrayBuffer());
        results.push({
          wire: wire.length === expected.length && wire.every((byte, index) => byte === expected[index]),
          plain: plain.length === input.length && plain.every((byte, index) => byte === input[index]),
          bounded: records.every((record) => record.length <= 1801),
          lazy,
          prefixHasBackpressure,
          unlocked: !source.locked,
          opened,
          stopped,
          posted,
          seeded,
        });
      }
      return results;
    }, configuration);

    for (const [index, check] of checks.entries()) {
      expect(check).toEqual({
        wire: true,
        plain: true,
        bounded: true,
        lazy: true,
        prefixHasBackpressure: true,
        unlocked: true,
        opened: 2,
        stopped: 2,
        posted: index === 0 ? 5 : 6,
        seeded: index === 3 ? 1 : 0,
      });
    }
  });
}

test("parallel preset zlib cancels a pending Worker wave and releases its producer", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const results = await page.evaluate(async () => {
    const { compressStream } = await import(
      "/src/codec/native.ts" as string
    ) as typeof import("../../src/codec/native.ts");
    const { compileSharedWasm } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const sharedWasm = await compileSharedWasm(await fetch("/src/native/shared/opfs-simd.wasm"));
    const results = [];
    for (const abort of [false, true]) {
      const dispatched = Promise.withResolvers<void>();
      const signal = new AbortController();
      const reason = new Error(abort ? "producer abort" : "consumer cancellation");
      let cancelled: unknown;
      let stopped = 0;
      let posted = 0;
      const input = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(16384));
        },
        cancel(value) {
          cancelled = value;
        },
      }, { highWaterMark: 0 });
      const reader = compressStream(input, "deflate", {
        signal: signal.signal,
        zlibDictionary: Uint8Array.of(20, 31, 119, 194),
        parallelDeflate: {
          memory: "wasm-shared",
          sharedWasm,
          workers: 2,
          replyTimeoutMs: 5000,
          createWorker() {
            const worker = new Worker("/tests/browser/fixtures/parallel.worker.ts?mode=silent", { type: "module" });
            return {
              addEventListener: worker.addEventListener.bind(worker),
              removeEventListener: worker.removeEventListener.bind(worker),
              postMessage(data: unknown) {
                worker.postMessage(data);
                if (++posted === 2) dispatched.resolve();
              },
              terminate() {
                stopped++;
                worker.terminate();
              },
            };
          },
        },
      }).getReader();
      const header = await reader.read();
      const pending = reader.read().then((value) => value.done, (error) => error === reason);
      await dispatched.promise;
      if (abort) signal.abort(reason);
      else await reader.cancel(reason);
      const ended = await pending;
      reader.releaseLock();
      results.push({
        header: header.value?.length,
        ended,
        propagated: cancelled === reason,
        unlocked: !input.locked,
        stopped,
      });
    }
    return results;
  });
  expect(results).toEqual(Array.from({ length: 2 }, () => ({
    header: 6,
    ended: true,
    propagated: true,
    unlocked: true,
    stopped: 2,
  })));
});
