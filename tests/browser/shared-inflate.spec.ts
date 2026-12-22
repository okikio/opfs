import { expect, test } from "@playwright/test";

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`public shared DEFLATE reads through ${variant} ${delivery} Wasm`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const receipt = await page.evaluate(async ({ variant, delivery }) => {
        const { compileEmbeddedSharedWasm, compileSharedWasm, decompressSharedDeflate } = await import(
          "/src/native/shared.ts" as string
        ) as typeof import("../../src/native/shared.ts");
        const { zlibDictionaries } = await import(
          "/tests/harness/zlib-dictionary.ts" as string
        ) as typeof import("../harness/zlib-dictionary.ts");
        const name = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/${name}`))
          : await compileEmbeddedSharedWasm(variant, delivery);
        const load = async (name: string) => {
          const response = await fetch(`/crates/core/tests/fixtures/deflate/${name}`);
          if (!response.ok) throw new Error(`Missing DEFLATE fixture ${name}.`);
          return response;
        };

        let opened = 0;
        let retired = 0;
        let staged = 0;
        let copied = 0;
        let largestOutput = 0;
        let lazy = true;
        let unlocked = true;
        function createWorker() {
          opened++;
          let index = 0;
          const worker = new Worker("/tests/browser/fixtures/shared-inflate.worker.ts", { type: "module" });
          return {
            addEventListener: worker.addEventListener.bind(worker),
            removeEventListener: worker.removeEventListener.bind(worker),
            postMessage(message: unknown) {
              const job = message as { index: number; lane?: { memory: WebAssembly.Memory } };
              if (job.index !== index++) throw new Error("Shared DEFLATE jobs arrived out of order.");
              if (job.lane) {
                if (job.index !== 0 || !(job.lane.memory.buffer instanceof SharedArrayBuffer)) {
                  throw new Error("The stream did not open an imported memory lane.");
                }
                staged++;
              } else if (job.index === 0) throw new Error("Missing first DEFLATE lane.");
              worker.postMessage(message);
            },
            terminate() {
              worker.terminate();
              retired++;
            },
          };
        }

        type Format = Parameters<typeof decompressSharedDeflate>[1];
        type Options = Omit<Parameters<typeof decompressSharedDeflate>[2], "module" | "createWorker">;
        async function read(wire: Uint8Array, format: Format, opts: Options, chunk: number) {
          let at = 0;
          const source = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (at === wire.length) return controller.close();
              const end = Math.min(at + chunk, wire.length);
              controller.enqueue(wire.subarray(at, end));
              at = end;
            },
          }, { highWaterMark: 0 });
          const started = opened;
          const output = decompressSharedDeflate(source, format, {
            module,
            createWorker,
            inputChunkBytes: 239,
            outputChunkBytes: 1013,
            ...opts,
          });
          lazy &&= !source.locked && at === 0 && opened === started;
          const retained: Uint8Array[] = [];
          const reader = output.getReader();
          try {
            for (let entry = await reader.read(); !entry.done; entry = await reader.read()) {
              const bytes = entry.value;
              if (!(bytes.buffer instanceof ArrayBuffer)) throw new Error("An output view escaped shared memory.");
              largestOutput = Math.max(largestOutput, bytes.length);
              retained.push(bytes);
            }
          } finally {
            reader.releaseLock();
            unlocked &&= !source.locked;
          }
          copied += retained.length;
          const result = new Uint8Array(retained.reduce((sum, bytes) => sum + bytes.length, 0));
          let offset = 0;
          for (const bytes of retained) {
            result.set(bytes, offset);
            offset += bytes.length;
          }
          return result;
        }

        async function refusal(
          wire: Uint8Array,
          format: Format,
          opts: Options,
          code: string,
        ) {
          try {
            await read(wire, format, opts, 7);
            return false;
          } catch (error) {
            return (error as { code?: string }).code === code;
          }
        }
        const fixtures = zlibDictionaries(await (await load("zlib-dictionary.tsv")).text());
        const dictionaries = [];
        for (const { wire, dictionary, expected } of fixtures) {
          const mutable = dictionary.slice();
          const result = read(wire, "deflate", { zlibDictionary: mutable, maxDecodedBytes: expected.length }, 1);
          mutable[0] = mutable[0]! ^ 1;
          const bytes = await result;
          dictionaries.push(bytes.length === expected.length && bytes.every((byte, at) => byte === expected[at]));
        }
        const { wire, dictionary, expected } = fixtures[0]!;
        const opts = { zlibDictionary: dictionary };
        const wrong = dictionary.slice();
        wrong[0] = wrong[0]! ^ 1;
        const corrupt = wire.slice();
        corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1;
        const extra = new Uint8Array(wire.length + 1);
        extra.set(wire);
        const failures = [
          await refusal(wire, "deflate", {}, "unsupported-profile"),
          await refusal(wire, "deflate", { zlibDictionary: wrong }, "checksum-mismatch"),
          await refusal(wire.subarray(0, 5), "deflate", opts, "invalid-archive"),
          await refusal(corrupt, "deflate", opts, "checksum-mismatch"),
          await refusal(extra, "deflate", opts, "invalid-archive"),
          await refusal(wire, "deflate", { ...opts, maxDecodedBytes: expected.length - 1 }, "budget-exceeded"),
        ];

        const response = await fetch("/tests/fixtures/compression/independent.json");
        const compression = await response.json();
        const empty = Uint8Array.from(atob(compression.formats.gzip.empty), (value) => value.charCodeAt(0));
        const sequence = Uint8Array.from([...empty, ...empty]);
        failures.push(await refusal(sequence, "gzip", { concatenatedGzip: true, maxBlocks: 1 }, "budget-exceeded"));
        const emptySequence = await read(sequence, "gzip", { concatenatedGzip: true, maxBlocks: 2 }, 1);

        const formats = [];
        for (
          const [format, asset, count] of [
            ["deflate-raw", "dynamic.raw", 1],
            ["deflate", "dynamic.zlib", 1],
            ["gzip", "dynamic.gzip", 1],
            ["gzip", "dynamic.gzip", 2],
          ] as const
        ) {
          const member = new Uint8Array(await (await load(asset)).arrayBuffer());
          const encoded = new Uint8Array(member.length * count);
          for (let i = 0; i < count; i++) encoded.set(member, i * member.length);
          const bytes = await read(encoded, format, { concatenatedGzip: count > 1 }, 821);
          formats.push(
            bytes.length === 135001 * count &&
              bytes.every((value, at) => value === (((at % 135001) % 7001) * 23) % 251),
          );
        }
        return {
          dictionaries,
          failures,
          formats,
          emptySequence: emptySequence.length,
          opened,
          retired,
          staged,
          copied,
          largestOutput,
          lazy,
          unlocked,
        };
      }, { variant, delivery });
      expect(receipt).toEqual({
        dictionaries: [true, true],
        failures: [true, true, true, true, true, true, true],
        emptySequence: 0,
        formats: [true, true, true, true],
        opened: 14,
        retired: 14,
        staged: 14,
        copied: expect.any(Number),
        largestOutput: 1013,
        lazy: true,
        unlocked: true,
      });
      expect(receipt.copied).toBeGreaterThan(500);
    });
  }
}

test("public shared DEFLATE retires a pending Worker on cancel, abort, or timeout", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const receipts = await page.evaluate(async () => {
    const { compileEmbeddedSharedWasm, decompressSharedDeflate } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const module = await compileEmbeddedSharedWasm();
    const results = [];
    for (const mode of ["cancel", "abort", "timeout", "factory-abort"] as const) {
      const dispatched = Promise.withResolvers<void>();
      const lifetime = new AbortController();
      const reason = new Error(mode);
      let returned: unknown;
      let retired = 0;
      const source = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(Uint8Array.of(0x78));
        },
        cancel(value) {
          returned = value;
        },
      }, { highWaterMark: 0 });
      const stream = decompressSharedDeflate(source, "deflate", {
        module,
        signal: lifetime.signal,
        replyTimeoutMs: mode === "timeout" ? 40 : 5000,
        zlibDictionary: new Uint8Array([1, 2]),
        createWorker() {
          const worker = new Worker("/tests/browser/fixtures/shared-inflate.worker.ts?silent", { type: "module" });
          if (mode === "factory-abort") lifetime.abort(reason);
          return {
            addEventListener: worker.addEventListener.bind(worker),
            removeEventListener: worker.removeEventListener.bind(worker),
            postMessage(job: unknown) {
              worker.postMessage(job);
              dispatched.resolve();
            },
            terminate() {
              retired++;
              worker.terminate();
            },
          };
        },
      });
      const reader = stream.getReader();
      const pending = reader.read().then(
        (result) => mode === "cancel" && result.done,
        (error) => mode === "timeout" ? error.message.includes("did not reply") : error === reason,
      );
      if (mode !== "factory-abort") await dispatched.promise;
      if (mode === "cancel") await reader.cancel(reason);
      if (mode === "abort") lifetime.abort(reason);
      const ended = await pending;
      reader.releaseLock();
      results.push({
        ended,
        retired,
        unlocked: !source.locked,
        propagated: mode === "timeout" ? String(returned).includes("did not reply") : returned === reason,
      });
    }
    return results;
  });
  expect(receipts).toEqual(Array.from({ length: 4 }, () => ({
    ended: true,
    retired: 1,
    unlocked: true,
    propagated: true,
  })));
});
