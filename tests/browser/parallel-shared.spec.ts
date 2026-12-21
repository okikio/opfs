import { expect, test } from "@playwright/test";

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`${variant} ${delivery} Wasm prepares ordered batches in one shared linear arena`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const checks = await page.evaluate(async ({ variant, delivery }) => {
        const { encodeDeflateParallel } = await import(
          "/src/codec/parallel.ts" as string
        ) as typeof import("../../src/codec/parallel.ts");
        const { compileSharedWasm, compileEmbeddedSharedWasm } = await import(
          "/src/native/shared.ts" as string
        ) as typeof import("../../src/native/shared.ts");
        const wasm = delivery === "raw"
          ? await compileSharedWasm(
            await fetch(`/src/native/shared/${variant === "scalar" ? "opfs.wasm" : "opfs-simd.wasm"}`),
          )
          : await compileEmbeddedSharedWasm(variant, delivery);
        const long = new Uint8Array(640 * 1024 + 19);
        let random = 0x13579bdf;
        for (let index = 0; index < long.length; index++) {
          random ^= random << 13;
          random ^= random >>> 17;
          random ^= random << 5;
          long[index] = Math.floor(index / 16384) % 3 === 0 ? random : index % 251;
        }
        const results = [];
        for (const format of ["deflate-raw", "deflate", "gzip"] as const) {
          const plain = format === "deflate-raw" ? long.subarray(0, 2 * 8 * 16384) : long;
          const expected = await encodeDeflateParallel(plain, format);
          const lanes: {
            memory: WebAssembly.Memory;
            state: number;
            length: number;
            output: number;
            stack: number;
            tls: number;
          }[] = [];
          const completed: number[] = [];
          let retired = 0;
          let published = 0;
          const options = {
            memory: "wasm-shared" as const,
            sharedWasm: wasm,
            workers: 2,
            createWorker() {
              const worker = new Worker("/tests/browser/fixtures/parallel.worker.ts", { type: "module" });
              worker.addEventListener("message", ({ data }) => {
                if (typeof data.written === "number" && data.written > 0) completed.push(data.job);
              });
              return {
                addEventListener: worker.addEventListener.bind(worker),
                removeEventListener: worker.removeEventListener.bind(worker),
                postMessage(data: { shared: boolean; job: number; lane?: typeof lanes[number] }) {
                  if (!data.shared) throw new Error("Expected a shared linear-memory job.");
                  if (data.lane) lanes.push(data.lane);
                  published++;
                  worker.postMessage(data);
                },
                terminate() {
                  retired++;
                  worker.terminate();
                },
              };
            },
          };
          const actual = await encodeDeflateParallel(plain, format, { ...options, maxOutputBytes: expected.length });
          const stream = new Blob([actual]).stream().pipeThrough(new DecompressionStream(format));
          const decoded = new Uint8Array(await new Response(stream).arrayBuffer());
          const memory = lanes[0]!.memory;
          const bytes = memory.buffer.byteLength;
          const oneArena = lanes.length === 2 &&
            lanes.every((lane) => lane.memory === memory && lane.length === plain.length);
          const disjoint =
            new Set(lanes.flatMap(({ state, output, stack, tls }) => [state, output, stack, tls])).size === 8;
          const correct = actual.length === expected.length && actual.every((byte, index) => byte === expected[index]);
          const verified = decoded.length === plain.length && decoded.every((byte, index) => byte === plain[index]);
          let refused = false;
          try {
            await encodeDeflateParallel(plain, format, { ...options, maxOutputBytes: expected.length - 1 });
          } catch (error) {
            refused = /exceeds its admitted/.test(String(error));
          }
          results.push({
            correct,
            verified,
            oneArena,
            disjoint,
            shared: memory.buffer instanceof SharedArrayBuffer && bytes >= plain.length,
            allJobs: completed.length === 2 * (Math.floor(plain.length / (8 * 16384)) + 1) &&
              completed.length === published,
            retired,
            refused,
          });
        }
        return results;
      }, { variant, delivery });

      expect(checks).toEqual(Array.from({ length: 3 }, () => ({
        correct: true,
        verified: true,
        oneArena: true,
        disjoint: true,
        shared: true,
        allJobs: true,
        retired: 4,
        refused: true,
      })));
    });
  }
}

test("cancelling shared Wasm encoding retires the whole arena", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const result = await page.evaluate(async () => {
    const { encodeDeflateParallel } = await import(
      "/src/codec/parallel.ts" as string
    ) as typeof import("../../src/codec/parallel.ts");
    const { compileSharedWasm } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const wasm = await compileSharedWasm(await fetch("/src/native/shared/opfs.wasm"));
    const signal = new AbortController();
    let retired = 0;
    let failed = false;
    try {
      await encodeDeflateParallel(new Uint8Array(512 * 1024), "gzip", {
        memory: "wasm-shared",
        sharedWasm: wasm,
        workers: 2,
        signal: signal.signal,
        createWorker() {
          const worker = new Worker("/tests/browser/fixtures/parallel.worker.ts", { type: "module" });
          return {
            addEventListener: worker.addEventListener.bind(worker),
            removeEventListener: worker.removeEventListener.bind(worker),
            postMessage(data) {
              worker.postMessage(data);
              queueMicrotask(() => signal.abort("stop shared encode"));
            },
            terminate() {
              retired++;
              worker.terminate();
            },
          };
        },
      });
    } catch (reason) {
      failed = reason === "stop shared encode";
    }
    return { failed, retired };
  });
  expect(result).toEqual({ failed: true, retired: 2 });
});

test("shared Wasm rejects a nonisolated browser before creating workers", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/index.html");
  const result = await page.evaluate(async () => {
    const { encodeDeflateParallel } = await import(
      "/src/codec/parallel.ts" as string
    ) as typeof import("../../src/codec/parallel.ts");
    const module = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
    let created = false;
    let refused = false;
    try {
      await encodeDeflateParallel(new Uint8Array(512 * 1024), "gzip", {
        memory: "wasm-shared",
        sharedWasm: module,
        createWorker() {
          created = true;
          throw new Error("Unexpected Worker creation");
        },
      });
    } catch (reason) {
      refused = /isolated browser context/.test(String(reason));
    }
    return { isolated: crossOriginIsolated, created, refused };
  });
  expect(result).toEqual({ isolated: false, created: false, refused: true });
});
