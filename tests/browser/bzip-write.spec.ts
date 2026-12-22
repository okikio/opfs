import { expect, test } from "@playwright/test";
import corpus from "../fixtures/bzip/independent.json" with { type: "json" };

test("portable BZip2 writes a complete multiblock member in the browser", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const input = corpus.fixtures.find(({ name }) => name === "multiblock")!;
  const result = await page.evaluate(async (body) => {
    const { createBzipEncoder, createBzipDecoder } = await import(
      "/src/codec/bzip/mod.ts" as string
    ) as typeof import("../../src/codec/bzip/mod.ts");
    const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
    const plain = Uint8Array.from(atob(body), (byte) => byte.charCodeAt(0));
    const encoder = createBzipEncoder(createByteSource(plain), { outputChunkBytes: 1023 });
    const packed = new Uint8Array(await new Response(encoder.stream).arrayBuffer());
    const decoder = createBzipDecoder(createByteSource(packed), { inputChunkBytes: 779 });
    const output = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
    return {
      exact: output.length === plain.length && output.every((byte, i) => byte === plain[i]),
      written: await encoder.finished,
      read: await decoder.finished,
    };
  }, input.body);
  expect(result).toMatchObject({
    exact: true,
    written: { status: "complete", blocks: 4 },
    read: { status: "complete", integrity: "checksum-verified", verifiedBlocks: 4 },
  });
});

const fixture = corpus.fixtures.find(({ name }) => name === "multiblock")!;
for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["file", "raw", "gzip"] as const) {
    test(`BZip2 writes exact members through ${delivery} ${variant} Wasm in the browser`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const result = await page.evaluate(async ({ body, variant, delivery }) => {
        const { createBzipEncoder } = await import(
          "/src/codec/bzip/write.ts" as string
        ) as typeof import("../../src/codec/bzip/write.ts");
        const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
        const { createEmbeddedWasmNative } = await import(
          "/src/native/embedded.ts" as string
        ) as typeof import("../../src/native/embedded.ts");
        const { createRawEmbeddedWasmNative } = await import(
          "/src/native/embedded-raw.ts" as string
        ) as typeof import("../../src/native/embedded-raw.ts");
        const { createWasmNative } = await import(
          "/src/native/wasm.ts" as string
        ) as typeof import("../../src/native/wasm.ts");
        using native = delivery === "gzip"
          ? await createEmbeddedWasmNative(variant)
          : delivery === "raw"
          ? await createRawEmbeddedWasmNative(variant)
          : await createWasmNative(
            await (await fetch(`/src/native/opfs${variant === "simd" ? "-simd" : ""}.wasm`)).arrayBuffer(),
          );
        const source = createByteSource(Uint8Array.from(atob(body), (character) => character.charCodeAt(0)));
        const portable = createBzipEncoder(source);
        const reference = new Uint8Array(await new Response(portable.stream).arrayBuffer());
        const expected = await portable.finished;
        const writer = createBzipEncoder(source, {
          encoderBackend: "native",
          native,
          outputChunkBytes: 1023,
          maxOutputBytes: reference.length,
        });
        const bytes = new Uint8Array(await new Response(writer.stream).arrayBuffer());
        const receipt = await writer.finished;
        return {
          exact: bytes.length === reference.length && bytes.every((byte, index) => byte === reference[index]),
          receipt,
          expected,
        };
      }, { body: fixture.body, delivery, variant });
      expect(result.exact).toBe(true);
      expect(result.receipt).toMatchObject({
        status: "complete",
        blocks: 4,
        steps: result.expected.steps,
        work: result.expected.work,
      });
    });
  }
}

for (const transport of ["transfer", "shared"] as const) {
  test(`BZip2 Worker writes ordered blocks over ${transport}`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const actual = await page.evaluate(async ({ body, transport }) => {
      const { createBzipEncoder } = await import(
        "/src/codec/bzip/mod.ts" as string
      ) as typeof import("../../src/codec/bzip/mod.ts");
      const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
      const plain = Uint8Array.from(atob(body), (byte) => byte.charCodeAt(0));
      const source = createByteSource(plain);
      const reference = createBzipEncoder(source);
      const expected = new Uint8Array(await new Response(reference.stream).arrayBuffer());
      const proof = await reference.finished;
      let jobs = 0;
      let terminated = 0;
      let correctTransport = true;
      const createWorker = () => {
        const endpoint = new Worker("/tests/browser/fixtures/bzip-write.worker.ts", { type: "module" });
        return {
          addEventListener: endpoint.addEventListener.bind(endpoint),
          removeEventListener: endpoint.removeEventListener.bind(endpoint),
          postMessage(job: unknown, options?: StructuredSerializeOptions | Transferable[]) {
            jobs++;
            const transfer = Array.isArray(options) ? options : options?.transfer ?? [];
            endpoint.postMessage(job, transfer);
            const { input } = job as { input: Uint8Array };
            correctTransport &&= transport === "transfer"
              ? input.buffer.byteLength === 0
              : input.buffer instanceof SharedArrayBuffer && transfer.length === 0;
          },
          terminate() {
            endpoint.terminate();
            terminated++;
          },
        };
      };
      const writer = createBzipEncoder(source, {
        outputChunkBytes: 1023,
        maxSteps: proof.steps,
        maxOutputBytes: expected.length,
        maxMemoryBytes: 16 * 1024 * 1024,
        worker: { createWorker, transport, workers: 4 },
      });
      const bytes = new Uint8Array(await new Response(writer.stream).arrayBuffer());
      const receipt = await writer.finished;
      return {
        exact: bytes.length === expected.length && bytes.every((byte, index) => byte === expected[index]),
        jobs,
        terminated,
        correctTransport,
        sourceIntact: plain.length === proof.work.sourceBytes,
        exactWork: receipt.steps === proof.steps && JSON.stringify(receipt.work) === JSON.stringify(proof.work),
        blocks: receipt.blocks,
      };
    }, { body: fixture.body, transport });
    expect(actual).toEqual({
      exact: true,
      jobs: 4,
      terminated: 1,
      correctTransport: true,
      sourceIntact: true,
      exactWork: true,
      blocks: 4,
    });
  });
}

test("BZip2 retires a pending writer Worker on cancellation and propagates remote work refusal", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const result = await page.evaluate(async () => {
    const { createBzipEncoder } = await import(
      "/src/codec/bzip/mod.ts" as string
    ) as typeof import("../../src/codec/bzip/mod.ts");
    const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
    const started = Promise.withResolvers<void>();
    const bytes = Uint8Array.of(1, 2, 3);
    let stopped = 0;
    const createWorker = (silent = false) => {
      const endpoint = new Worker(`/tests/browser/fixtures/bzip-write.worker.ts${silent ? "?silent" : ""}`, {
        type: "module",
      });
      return {
        addEventListener: endpoint.addEventListener.bind(endpoint),
        removeEventListener: endpoint.removeEventListener.bind(endpoint),
        postMessage(job: unknown, options?: StructuredSerializeOptions | Transferable[]) {
          endpoint.postMessage(job, Array.isArray(options) ? options : options?.transfer ?? []);
          started.resolve();
        },
        terminate() {
          endpoint.terminate();
          stopped++;
        },
      };
    };
    const cancelled = createBzipEncoder(createByteSource(bytes), {
      worker: { createWorker: () => createWorker(true) },
    });
    const reader = cancelled.stream.getReader();
    const reading = reader.read();
    await started.promise;
    await reader.cancel();
    const done = (await reading).done;
    const receipt = await cancelled.finished;

    const refused = createBzipEncoder(createByteSource(bytes), {
      maxSteps: 33,
      worker: { createWorker: () => createWorker() },
    });
    let code;
    try {
      await refused.stream.getReader().read();
    } catch (reason) {
      if (reason instanceof Error && "code" in reason) code = reason.code;
    }
    await refused.finished.catch(() => {});
    return { done, status: receipt.status, written: receipt.work.outputBytes, code, stopped };
  });
  expect(result).toEqual({ done: true, status: "cancelled", written: 0, code: "budget-exceeded", stopped: 2 });
});

for (const transport of ["transfer", "shared"] as const) {
  test(`BZip2 commits out-of-order Worker replies over ${transport} in source order`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const result = await page.evaluate(async ({ body, transport }) => {
      const { createBzipEncoder } = await import(
        "/src/codec/bzip/mod.ts" as string
      ) as typeof import("../../src/codec/bzip/mod.ts");
      const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
      const source = createByteSource(Uint8Array.from(atob(body), (byte) => byte.charCodeAt(0)));
      const reference = createBzipEncoder(source);
      const expected = new Uint8Array(await new Response(reference.stream).arrayBuffer());
      const { steps } = await reference.finished;
      const release = Promise.withResolvers<void>();
      const order: number[] = [];
      let opened = 0;
      let closed = 0;
      const encoder = createBzipEncoder(source, {
        outputChunkBytes: 127,
        maxMemoryBytes: 16 * 1024 * 1024,
        worker: {
          workers: 4,
          transport,
          createWorker() {
            const id = opened++;
            const endpoint = new Worker("/tests/browser/fixtures/bzip-write.worker.ts", { type: "module" });
            endpoint.addEventListener("message", () => {
              order.push(id);
              if (id === 1) release.resolve();
            }, { once: true });
            return {
              addEventListener: endpoint.addEventListener.bind(endpoint),
              removeEventListener: endpoint.removeEventListener.bind(endpoint),
              postMessage(job: unknown, options?: StructuredSerializeOptions | Transferable[]) {
                const transfer = Array.isArray(options) ? options : options?.transfer ?? [];
                if (id === 0) void release.promise.then(() => endpoint.postMessage(job, transfer));
                else endpoint.postMessage(job, transfer);
              },
              terminate() {
                endpoint.terminate();
                closed++;
              },
            };
          },
        },
      });
      const bytes = new Uint8Array(await new Response(encoder.stream).arrayBuffer());
      const receipt = await encoder.finished;
      return {
        early: order.indexOf(1) < order.indexOf(0),
        exact: bytes.length === expected.length && bytes.every((byte, index) => byte === expected[index]),
        exactSteps: receipt.steps === steps,
        opened,
        closed,
      };
    }, { body: fixture.body, transport });
    expect(result).toEqual({ early: true, exact: true, exactSteps: true, opened: 4, closed: 4 });
  });
}

test("BZip2 drains earlier Worker output before reporting a later source failure", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const result = await page.evaluate(async () => {
    const { createBzipEncoder } = await import(
      "/src/codec/bzip/mod.ts" as string
    ) as typeof import("../../src/codec/bzip/mod.ts");
    const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
    const source = createByteSource(new Uint8Array(2 * 65536).fill(65));
    const failure = new Error("Second block unavailable.");
    const encoder = createBzipEncoder({
      ...source,
      read(offset, length, options) {
        if (offset) return Promise.reject(failure);
        return source.read(offset, length, options);
      },
    }, {
      worker: {
        workers: 2,
        createWorker: () => new Worker("/tests/browser/fixtures/bzip-write.worker.ts", { type: "module" }),
      },
    });
    const reader = encoder.stream.getReader();
    const prefix = await reader.read();
    const streamFailure = await reader.read().catch((reason: unknown) => reason === failure);
    const receiptFailure = await encoder.finished.catch((reason: unknown) => reason === failure);
    return {
      header: prefix.value && Array.from(prefix.value.subarray(0, 4)),
      streamFailure,
      receiptFailure,
    };
  });
  expect(result).toEqual({ header: [66, 90, 104, 49], streamFailure: true, receiptFailure: true });
});

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`BZip2 Wasm writer Workers preserve output over both transports using ${delivery} ${variant}`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const results = await page.evaluate(async ({ body, variant, delivery }) => {
        const { createBzipEncoder } = await import(
          "/src/codec/bzip/mod.ts" as string
        ) as typeof import("../../src/codec/bzip/mod.ts");
        const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
        const source = createByteSource(Uint8Array.from(atob(body), (byte) => byte.charCodeAt(0)));
        const reference = createBzipEncoder(source);
        const expected = new Uint8Array(await new Response(reference.stream).arrayBuffer());
        const proof = await reference.finished;
        const results = [];
        for (const transport of ["transfer", "shared"] as const) {
          let opened = 0;
          const encoder = createBzipEncoder(source, {
            maxMemoryBytes: 16 * 1024 * 1024,
            outputChunkBytes: 1023,
            maxOutputBytes: expected.length,
            worker: {
              backend: "wasm",
              workers: 4,
              transport,
              createWorker() {
                opened++;
                return new Worker(
                  `/tests/browser/fixtures/bzip-write.worker.ts?variant=${variant}&delivery=${delivery}`,
                  {
                    type: "module",
                  },
                );
              },
            },
          });
          const bytes = new Uint8Array(await new Response(encoder.stream).arrayBuffer());
          const receipt = await encoder.finished;
          results.push({
            exact: bytes.length === expected.length && bytes.every((value, index) => value === expected[index]),
            steps: receipt.steps === proof.steps,
            blocks: receipt.blocks,
            opened,
          });
        }
        return results;
      }, { body: fixture.body, variant, delivery });
      expect(results).toEqual([
        { exact: true, steps: true, blocks: 4, opened: 4 },
        { exact: true, steps: true, blocks: 4, opened: 4 },
      ]);
    });
  }
}

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`BZip2 writer Workers share one Wasm arena with ${delivery} ${variant}`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const result = await page.evaluate(async ({ body, variant, delivery }) => {
        const { createBzipEncoder } = await import(
          "/src/codec/bzip/mod.ts" as string
        ) as typeof import("../../src/codec/bzip/mod.ts");
        const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
        const { compileSharedWasm, compileEmbeddedSharedWasm } = await import(
          "/src/native/shared.ts" as string
        ) as typeof import("../../src/native/shared.ts");
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/opfs${variant === "simd" ? "-simd" : ""}.wasm`))
          : await compileEmbeddedSharedWasm(variant, delivery);
        const blockFixture = Uint8Array.from(atob(body), (byte) => byte.charCodeAt(0));
        const plain = new Uint8Array(2 * blockFixture.length);
        plain.set(blockFixture);
        plain.set(blockFixture, blockFixture.length);
        const source = createByteSource(plain);
        const portable = createBzipEncoder(source);
        const expected = new Uint8Array(await new Response(portable.stream).arrayBuffer());
        const proof = await portable.finished;
        const memories = new Set<WebAssembly.Memory>();
        const stacks = new Set<number>();
        const slots = new Set<number>();
        let closed = 0;
        const writer = createBzipEncoder(source, {
          maxMemoryBytes: 20 * 1024 * 1024,
          outputChunkBytes: 1023,
          maxOutputBytes: expected.length,
          worker: {
            backend: "shared-wasm",
            module,
            workers: 4,
            createWorker() {
              const endpoint = new Worker("/tests/browser/fixtures/bzip-write.worker.ts?shared", { type: "module" });
              return {
                addEventListener: endpoint.addEventListener.bind(endpoint),
                removeEventListener: endpoint.removeEventListener.bind(endpoint),
                postMessage(job: unknown) {
                  const { lane } = job as { lane?: { memory: WebAssembly.Memory; stack: number; offset: number } };
                  if (lane) {
                    memories.add(lane.memory);
                    stacks.add(lane.stack);
                    slots.add(lane.offset);
                  }
                  endpoint.postMessage(job);
                },
                terminate() {
                  endpoint.terminate();
                  closed++;
                },
              };
            },
          },
        });
        const bytes = new Uint8Array(await new Response(writer.stream).arrayBuffer());
        const receipt = await writer.finished;
        return {
          exact: bytes.length === expected.length && bytes.every((value, index) => value === expected[index]),
          steps: receipt.steps === proof.steps,
          blocks: receipt.blocks,
          memories: memories.size,
          stacks: stacks.size,
          slots: slots.size,
          closed,
        };
      }, { body: fixture.body, variant, delivery });
      expect(result).toEqual({ exact: true, steps: true, blocks: 7, memories: 1, stacks: 4, slots: 4, closed: 4 });
    });
  }
}

test("BZip2 retires shared Wasm writer Workers with pending requests", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const result = await page.evaluate(async () => {
    const { createBzipEncoder } = await import(
      "/src/codec/bzip/mod.ts" as string
    ) as typeof import("../../src/codec/bzip/mod.ts");
    const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
    const { compileEmbeddedSharedWasm } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const admitted = Promise.withResolvers<void>();
    let jobs = 0;
    let stopped = 0;
    const encoder = createBzipEncoder(createByteSource(new Uint8Array(2 * 65536)), {
      worker: {
        backend: "shared-wasm",
        module: await compileEmbeddedSharedWasm(),
        workers: 2,
        createWorker() {
          const endpoint = new Worker("/tests/browser/fixtures/bzip-write.worker.ts?shared&silent", { type: "module" });
          return {
            addEventListener: endpoint.addEventListener.bind(endpoint),
            removeEventListener: endpoint.removeEventListener.bind(endpoint),
            postMessage(job: unknown) {
              endpoint.postMessage(job);
              if (++jobs === 2) admitted.resolve();
            },
            terminate() {
              endpoint.terminate();
              stopped++;
            },
          };
        },
      },
    });
    const reader = encoder.stream.getReader();
    const reading = reader.read();
    await admitted.promise;
    await reader.cancel();
    const { done } = await reading;
    const { status, work } = await encoder.finished;
    return { done, status, stopped, written: work.outputBytes };
  });
  expect(result).toEqual({ done: true, status: "cancelled", stopped: 2, written: 0 });
});
