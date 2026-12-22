import { expect, test } from "@playwright/test";
import type { DedicatedWorkerType } from "../../src/worker/request.ts";

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`shared Snappy orders ${variant} ${delivery} Worker replies`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const observed = await page.evaluate(async ({ variant, delivery }) => {
        const { compileSharedWasm, compileEmbeddedSharedWasm, readSharedSnappy } = await import(
          "/src/native/shared.ts" as string
        ) as typeof import("../../src/native/shared.ts");
        const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
        const name = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/${name}`))
          : await compileEmbeddedSharedWasm(variant, delivery);
        const fixture = await fetch("/crates/core/tests/fixtures/snappy/libsnappy.sz");
        const source = createByteSource(new Uint8Array(await fixture.arrayBuffer()));
        const lanes: {
          memory: WebAssembly.Memory;
          stack: number;
          tls: number;
          input: number;
          output: number;
        }[] = [];
        const replies: number[] = [];
        const ready = Promise.withResolvers<void>();
        let opened = 0, retired = 0;
        const stream = readSharedSnappy(source, {
          module,
          workers: 2,
          maxDecodedBytes: 65545,
          maxOutputBytes: 65545,
          createWorker() {
            const slot = opened++;
            const worker = new Worker("/tests/browser/fixtures/shared-snappy.worker.ts", { type: "module" });
            worker.addEventListener("message", () => {
              replies.push(slot);
              if (slot === 1) ready.resolve();
            });
            return {
              addEventListener: worker.addEventListener.bind(worker),
              removeEventListener: worker.removeEventListener.bind(worker),
              postMessage(job) {
                const { lane, index } = job as { lane?: typeof lanes[number]; index: number };
                if (lane) lanes.push(lane);
                if (slot === 0 && index === 0) void ready.promise.then(() => worker.postMessage(job));
                else worker.postMessage(job);
              },
              terminate() {
                retired++;
                worker.terminate();
              },
            };
          },
        });
        const lazy = opened === 0;
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        const [first, second, empty] = chunks;
        const pattern = new TextEncoder().encode("opfs");
        return {
          lazy,
          opened,
          retired,
          replies,
          shared: lanes.length === 2 && lanes[0]?.memory === lanes[1]?.memory &&
            lanes[0]?.memory.buffer instanceof SharedArrayBuffer,
          disjoint: (["stack", "tls", "input", "output"] as const).every((field) =>
            lanes[0]?.[field] !== lanes[1]?.[field]
          ),
          sizes: chunks.map(({ length }) => length),
          contents: first?.every((byte, at) => byte === pattern[at % 4]) &&
            new TextDecoder().decode(second) === "123456789" && empty?.length === 0,
          owned: chunks.every(({ buffer }) => buffer instanceof ArrayBuffer),
        };
      }, { variant, delivery });
      expect(observed).toEqual({
        lazy: true,
        opened: 2,
        retired: 2,
        replies: [1, 0, 0],
        shared: true,
        disjoint: true,
        sizes: [65536, 9, 0],
        contents: true,
        owned: true,
      });
    });
  }
}

test("shared Snappy preserves ordered failures and retires on abort and early return", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const observed = await page.evaluate(async () => {
    const { compileEmbeddedSharedWasm, readSharedSnappy } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
    const module = await compileEmbeddedSharedWasm();
    const fixture = await fetch("/crates/core/tests/fixtures/snappy/libsnappy.sz");
    const bytes = new Uint8Array(await fixture.arrayBuffer());
    let opened = 0, retired = 0;
    let stall = false;
    function createWorker(): DedicatedWorkerType {
      opened++;
      const worker = new Worker("/tests/browser/fixtures/shared-snappy.worker.ts", { type: "module" });
      return {
        addEventListener: worker.addEventListener.bind(worker),
        removeEventListener: worker.removeEventListener.bind(worker),
        postMessage(job) {
          if (!stall) worker.postMessage(job);
        },
        terminate() {
          retired++;
          worker.terminate();
        },
      };
    }
    const damaged = bytes.slice();
    damaged[3119] = damaged[3119]! ^ 1;
    const stream = readSharedSnappy(createByteSource(damaged), { module, createWorker });
    const prefix = (await stream.next()).value?.length;
    let checksum = false;
    try {
      await stream.next();
    } catch (error) {
      checksum = error instanceof Error && error.message.includes("CRC32C");
    }
    const closedAfterFailure = opened === retired;

    const fetched = Promise.withResolvers<Uint8Array>();
    const reading = Promise.withResolvers<void>();
    const base = createByteSource(bytes);
    let borrowed: AbortSignal | undefined;
    const source = {
      ...base,
      read(offset: number, length: number, options?: { signal?: AbortSignal }) {
        if (offset === 3098) {
          borrowed = options?.signal;
          reading.resolve();
          return fetched.promise;
        }
        return base.read(offset, length, options);
      },
    };
    const early = readSharedSnappy(source, { module, createWorker });
    const first = (await early.next()).value?.length;
    await reading.promise;
    await early.return(undefined);
    const closedAfterReturn = opened === retired && borrowed?.aborted;
    fetched.resolve(bytes.subarray(3098, 3102));

    stall = true;
    const ready = Promise.withResolvers<void>();
    const abort = new AbortController();
    const reason = new Error("Stop the shared Snappy read.");
    const stopped = readSharedSnappy(base, {
      module,
      signal: abort.signal,
      workers: 1,
      createWorker() {
        const worker = createWorker();
        return {
          ...worker,
          postMessage(job) {
            ready.resolve();
            worker.postMessage(job);
          },
        };
      },
    });
    const next = stopped.next().then(() => false, (error) => error === reason);
    await ready.promise;
    abort.abort(reason);
    const rejected = await next;
    const closedAfterAbort = opened === retired;

    const prior = opened;
    let budget = false;
    try {
      await readSharedSnappy(base, { module, createWorker, maxOutputBytes: 65535 }).next();
    } catch (error) {
      budget = (error as { code?: string }).code === "budget-exceeded";
    }
    return {
      prefix,
      checksum,
      closedAfterFailure,
      first,
      closedAfterReturn,
      rejected,
      closedAfterAbort,
      budget,
      noOpen: prior === opened,
    };
  });
  expect(observed).toEqual({
    prefix: 65536,
    checksum: true,
    closedAfterFailure: true,
    first: 65536,
    closedAfterReturn: true,
    rejected: true,
    closedAfterAbort: true,
    budget: true,
    noOpen: true,
  });
});

test("four shared Snappy slots admit the largest valid encoded body", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const observed = await page.evaluate(async () => {
    const { compileEmbeddedSharedWasm, readSharedSnappy } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
    const module = await compileEmbeddedSharedWasm("simd");
    const response = await fetch("/crates/core/tests/fixtures/snappy/libsnappy.sz");
    const reference = new Uint8Array(await response.arrayBuffer());
    const size = 65536;
    const width = 9 + 6 * size;
    const wire = new Uint8Array(10 + 4 + width + reference.length);
    wire.set(reference.subarray(0, 10));
    wire.set([0, width & 255, (width >>> 8) & 255, width >>> 16], 10);
    wire.set(reference.subarray(14, 18), 14);
    // Libsnappy also accepts the five-byte preamble and explicit four-byte length for each one-byte literal.
    wire.set([0x80, 0x80, 0x84, 0x80, 0], 18);
    const pattern = new TextEncoder().encode("opfs");
    for (let at = 0; at < size; at++) wire.set([0xfc, 0, 0, 0, 0, pattern[at % 4]!], 23 + at * 6);
    wire.set(reference, 14 + width);
    let opened = 0;
    const sizes = [];
    let first = true;
    let equal = true;
    for await (
      const chunk of readSharedSnappy(createByteSource(wire), {
        module,
        workers: 4,
        createWorker() {
          opened++;
          return new Worker("/tests/browser/fixtures/shared-snappy.worker.ts", { type: "module" });
        },
      })
    ) {
      if (first) equal = chunk.every((byte, at) => byte === pattern[at % 4]);
      first = false;
      sizes.push(chunk.length);
    }
    return { opened, equal, sizes };
  });
  expect(observed).toEqual({ opened: 4, equal: true, sizes: [65536, 65536, 9, 0] });
});
