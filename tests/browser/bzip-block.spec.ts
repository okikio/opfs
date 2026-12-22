import { expect, test } from "@playwright/test";
import fixture from "../fixtures/bzip/independent.json" with { type: "json" };

const { packed, body } = fixture.fixtures.find(({ name }) => name === "multiblock")!;

for (const transport of ["transfer", "shared"] as const) {
  test(`BZip2 verifies each block through a dedicated ${transport} Worker`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const proof = await page.evaluate(async ({ packed, body, transport }) => {
      const { createBzipDecoder } = await import(
        "/src/codec/bzip/mod.ts" as string
      ) as typeof import("../../src/codec/bzip/mod.ts");
      const { createBlobSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
      const fromBase64 = (value: string) => Uint8Array.from(atob(value), (byte) => byte.charCodeAt(0));
      const source = createBlobSource(new Blob([fromBase64(packed)]));
      const baseline = createBzipDecoder(source);
      await new Response(baseline.stream).arrayBuffer();
      const receipt = await baseline.finished;
      let opened = 0;
      let retired = 0;
      let requests = 0;
      let ownership = true;
      const worker = createBzipDecoder(source, {
        maxSteps: receipt.steps,
        maxDecodedBytes: receipt.work.decodedBytes,
        verificationWorker: {
          transport,
          createWorker() {
            opened++;
            const endpoint = new Worker("/tests/browser/fixtures/bzip-block.worker.ts", { type: "module" });
            return {
              addEventListener: endpoint.addEventListener.bind(endpoint),
              removeEventListener: endpoint.removeEventListener.bind(endpoint),
              postMessage(job: unknown, options?: Transferable[] | StructuredSerializeOptions) {
                const transfer = Array.isArray(options) ? options : options?.transfer ?? [];
                const buffer = (job as { table: Uint32Array }).table.buffer;
                endpoint.postMessage(job, transfer);
                requests++;
                ownership &&= transport === "transfer"
                  ? transfer.length === 1 && buffer.byteLength === 0
                  : transfer.length === 0 && buffer instanceof SharedArrayBuffer && buffer.byteLength > 0;
              },
              terminate() {
                retired++;
                endpoint.terminate();
              },
            };
          },
        },
      });
      const bytes = new Uint8Array(await new Response(worker.stream).arrayBuffer());
      const expected = fromBase64(body);
      const { memoryBytes, ...actual } = await worker.finished;
      const { memoryBytes: baselineMemory, ...reference } = receipt;
      return {
        exact: bytes.length === expected.length && bytes.every((byte, i) => byte === expected[i]),
        actual,
        reference,
        memory: memoryBytes - baselineMemory,
        opened,
        retired,
        requests,
        ownership,
      };
    }, { packed, body, transport });
    expect(proof.actual).toEqual(proof.reference);
    expect(proof).toMatchObject({
      exact: true,
      memory: transport === "shared" ? 4 : 0,
      opened: 1,
      retired: 1,
      requests: proof.reference.verifiedBlocks,
      ownership: true,
    });
  });
}

test("BZip2 rejects before publication and retires a Worker on cancellation", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const results = await page.evaluate(async (packed) => {
    const { createBzipDecoder } = await import(
      "/src/codec/bzip/mod.ts" as string
    ) as typeof import("../../src/codec/bzip/mod.ts");
    const { createBlobSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
    const results = [];
    for (const mode of ["crc", "budget", "cancel"] as const) {
      const bytes = Uint8Array.from(atob(packed), (value) => value.charCodeAt(0));
      if (mode === "crc") bytes[10] = bytes[10]! ^ 128;
      let retired = 0;
      let sent!: () => void;
      const posted = new Promise<void>((resolve) => sent = resolve);
      const decoder = createBzipDecoder(createBlobSource(new Blob([bytes])), {
        ...(mode === "budget" ? { maxDecodedBytes: 120_000 } : {}),
        ...(mode === "crc" ? { maxBlocks: 1 } : {}),
        verificationWorker: {
          workers: mode === "crc" ? 3 : 1,
          createWorker() {
            const endpoint = new Worker("/tests/browser/fixtures/bzip-block.worker.ts", { type: "module" });
            return {
              addEventListener: endpoint.addEventListener.bind(endpoint),
              removeEventListener: endpoint.removeEventListener.bind(endpoint),
              postMessage(job: unknown, options?: Transferable[] | StructuredSerializeOptions) {
                const transfer = Array.isArray(options) ? options : options?.transfer ?? [];
                endpoint.postMessage(job, transfer);
                sent();
              },
              terminate() {
                retired++;
                endpoint.terminate();
              },
            };
          },
        },
      });
      const reader = decoder.stream.getReader();
      const read = reader.read().then((next) => next.done ? "eof" : "published", (error) => error.code);
      if (mode === "cancel") {
        await posted;
        await reader.cancel();
      }
      const outcome = await read;
      const finished = await decoder.finished.then((receipt) => receipt.status, (error) => error.code);
      results.push({ mode, outcome, finished, retired });
    }
    return results;
  }, packed);
  expect(results).toEqual([
    { mode: "crc", outcome: "checksum-mismatch", finished: "checksum-mismatch", retired: 1 },
    { mode: "budget", outcome: "budget-exceeded", finished: "budget-exceeded", retired: 1 },
    { mode: "cancel", outcome: "eof", finished: "cancelled", retired: 1 },
  ]);
});

for (const transport of ["transfer", "shared"] as const) {
  test(`BZip2 preserves order with several ${transport} blocks in flight`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const proof = await page.evaluate(async ({ packed, body, transport }) => {
      const { createBzipDecoder } = await import(
        "/src/codec/bzip/mod.ts" as string
      ) as typeof import("../../src/codec/bzip/mod.ts");
      const { createBlobSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
      const fromBase64 = (value: string) => Uint8Array.from(atob(value), (byte) => byte.charCodeAt(0));
      const source = createBlobSource(new Blob([fromBase64(packed)]));
      const expected = fromBase64(body);
      const baseline = createBzipDecoder(source);
      await new Response(baseline.stream).arrayBuffer();
      const { memoryBytes, ...reference } = await baseline.finished;
      const work = [];
      for (const mode of ["parallel", "memory", "budget", "cancel"] as const) {
        let opened = 0;
        let retired = 0;
        let posted = 0;
        let releaseFirst!: () => void;
        let onPosted!: () => void;
        const firstMayReply = new Promise<void>((resolve) => releaseFirst = resolve);
        const secondPosted = new Promise<void>((resolve) => onPosted = resolve);
        const responses: number[] = [];
        const decoder = createBzipDecoder(source, {
          ...(mode === "memory" ? { maxMemoryBytes: memoryBytes + (transport === "shared" ? 4 : 0) } : {}),
          ...(mode === "budget" ? { maxSteps: reference.steps, maxDecodedBytes: reference.work.decodedBytes } : {}),
          verificationWorker: {
            transport,
            workers: 3,
            replyTimeoutMs: 5000,
            createWorker() {
              const index = ++opened;
              const endpoint = new Worker("/tests/browser/fixtures/bzip-block.worker.ts", { type: "module" });
              const events = new EventTarget();
              endpoint.addEventListener("message", async (event) => {
                if (mode === "cancel") return;
                if (mode === "parallel" && index === 1) await firstMayReply;
                responses.push(index);
                events.dispatchEvent(new MessageEvent("message", { data: event.data }));
                if (mode === "parallel" && index === 2) releaseFirst();
              });
              for (const type of ["error", "messageerror"]) {
                endpoint.addEventListener(type, () => events.dispatchEvent(new Event(type)));
              }
              return {
                addEventListener: events.addEventListener.bind(events),
                removeEventListener: events.removeEventListener.bind(events),
                postMessage(job: unknown, options?: Transferable[] | StructuredSerializeOptions) {
                  const transfer = Array.isArray(options) ? options : options?.transfer ?? [];
                  endpoint.postMessage(job, transfer);
                  if (++posted === 2) onPosted();
                },
                terminate() {
                  retired++;
                  endpoint.terminate();
                },
              };
            },
          },
        });
        if (mode === "cancel") {
          const reader = decoder.stream.getReader();
          const read = reader.read();
          await secondPosted;
          await reader.cancel();
          const next = await read;
          const receipt = await decoder.finished;
          work.push({ mode, opened, retired, cancelled: next.done && receipt.status === "cancelled" });
          continue;
        }
        const bytes = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
        const { memoryBytes: allocated, ...receipt } = await decoder.finished;
        work.push({
          mode,
          opened,
          retired,
          firstReply: responses[0],
          allocated,
          receipt,
          exact: bytes.length === expected.length && bytes.every((byte, i) => byte === expected[i]),
        });
      }
      return { work, reference, memoryBytes };
    }, { packed, body, transport });
    const [parallel, memory, budget, cancelled] = proof.work;
    expect(parallel).toMatchObject({ opened: 3, retired: 3, receipt: proof.reference, exact: true });
    expect(parallel!.firstReply).not.toBe(1);
    const control = transport === "shared" ? 4 : 0;
    expect(parallel!.allocated).toBe(proof.memoryBytes + control + 2 * (400_000 + control));
    for (const result of [memory, budget]) {
      expect(result).toMatchObject({
        opened: 1,
        retired: 1,
        receipt: proof.reference,
        exact: true,
        allocated: proof.memoryBytes + control,
      });
    }
    expect(cancelled).toMatchObject({ cancelled: true });
    expect(cancelled!.opened).toBeGreaterThanOrEqual(2);
    expect(cancelled!.retired).toBe(cancelled!.opened);
  });
}

for (const variant of ["scalar", "simd"] as const) {
  test(`BZip2 verifies independent blocks in private ${variant} Wasm Workers`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const proof = await page.evaluate(async ({ packed, body, variant }) => {
      const { createBzipDecoder } = await import(
        "/src/codec/bzip/mod.ts" as string
      ) as typeof import("../../src/codec/bzip/mod.ts");
      const { createBlobSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
      const fromBase64 = (value: string) => Uint8Array.from(atob(value), (byte) => byte.charCodeAt(0));
      const source = createBlobSource(new Blob([fromBase64(packed)]));
      const expected = fromBase64(body);
      const baseline = createBzipDecoder(source);
      await new Response(baseline.stream).arrayBuffer();
      const { memoryBytes, ...reference } = await baseline.finished;
      const results = [];
      for (const delivery of ["raw", "inline", "gzip"] as const) {
        for (const transport of ["transfer", "shared"] as const) {
          let opened = 0;
          let retired = 0;
          const decoder = createBzipDecoder(source, {
            verificationWorker: {
              transport,
              backend: "wasm",
              workers: 3,
              createWorker() {
                opened++;
                const endpoint = new Worker(
                  `/tests/browser/fixtures/bzip-block.worker.ts?variant=${variant}&delivery=${delivery}`,
                  { type: "module" },
                );
                return {
                  addEventListener: endpoint.addEventListener.bind(endpoint),
                  removeEventListener: endpoint.removeEventListener.bind(endpoint),
                  postMessage: endpoint.postMessage.bind(endpoint),
                  terminate() {
                    retired++;
                    endpoint.terminate();
                  },
                };
              },
            },
          });
          const bytes = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
          const { memoryBytes: allocated, ...receipt } = await decoder.finished;
          results.push({
            delivery,
            transport,
            opened,
            retired,
            allocated,
            receipt,
            exact: bytes.length === expected.length && bytes.every((byte, i) => byte === expected[i]),
          });
        }
      }
      const limited = createBzipDecoder(source, {
        maxDecodedBytes: 120_000,
        verificationWorker: {
          backend: "wasm",
          createWorker: () =>
            new Worker(
              `/tests/browser/fixtures/bzip-block.worker.ts?variant=${variant}&delivery=raw`,
              { type: "module" },
            ),
        },
      });
      const refused = await limited.stream.getReader().read().then(() => "published", (error) => error.code);
      const finished = await limited.finished.then(() => "complete", (error) => error.code);
      return { results, reference, memoryBytes, refused, finished };
    }, { packed, body, variant });
    expect(proof).toMatchObject({ refused: "budget-exceeded", finished: "budget-exceeded" });
    expect(proof.results).toHaveLength(6);
    for (const result of proof.results) {
      const slot = 800_000 + 1_036 + (result.transport === "shared" ? 4 : 0);
      expect(result).toMatchObject({
        opened: 3,
        retired: 3,
        allocated: proof.memoryBytes - 400_000 + 3 * slot,
        receipt: proof.reference,
        exact: true,
      });
    }
  });
}

for (const variant of ["scalar", "simd"] as const) {
  test(`BZip2 verifies independent blocks in imported shared ${variant} Wasm memory`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const proof = await page.evaluate(async ({ packed, body, variant }) => {
      const { createBzipDecoder } = await import(
        "/src/codec/bzip/mod.ts" as string
      ) as typeof import("../../src/codec/bzip/mod.ts");
      const { compileEmbeddedSharedWasm, compileSharedWasm } = await import(
        "/src/native/shared.ts" as string
      ) as typeof import("../../src/native/shared.ts");
      const { createBlobSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
      const fromBase64 = (value: string) => Uint8Array.from(atob(value), (byte) => byte.charCodeAt(0));
      const source = createBlobSource(new Blob([fromBase64(packed)]));
      const expected = fromBase64(body);
      const baseline = createBzipDecoder(source);
      await new Response(baseline.stream).arrayBuffer();
      const { memoryBytes, ...reference } = await baseline.finished;
      const results = [];
      for (const delivery of ["raw", "inline", "gzip"] as const) {
        const asset = variant === "scalar" ? "opfs.wasm" : "opfs-simd.wasm";
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/${asset}`))
          : await compileEmbeddedSharedWasm(variant, delivery);
        let opened = 0;
        let retired = 0;
        let direct = true;
        const lanes: { readonly memory: WebAssembly.Memory; readonly stack: number; readonly offset: number }[] = [];
        const decoder = createBzipDecoder(source, {
          ...(delivery === "gzip" ? { maxMemoryBytes: 2_000_000 } : {}),
          verificationWorker: {
            backend: "shared-wasm",
            module,
            workers: 3,
            createWorker() {
              opened++;
              const endpoint = new Worker("/tests/browser/fixtures/bzip-block.worker.ts?shared", { type: "module" });
              return {
                addEventListener: endpoint.addEventListener.bind(endpoint),
                removeEventListener: endpoint.removeEventListener.bind(endpoint),
                postMessage(job: unknown, options?: Transferable[] | StructuredSerializeOptions) {
                  const message = job as { readonly lane?: typeof lanes[number]; readonly table?: unknown };
                  if (message.lane) lanes.push(message.lane);
                  const transfer = Array.isArray(options) ? options : options?.transfer ?? [];
                  direct &&= transfer.length === 0 && message.table === undefined;
                  endpoint.postMessage(job, transfer);
                },
                terminate() {
                  retired++;
                  endpoint.terminate();
                },
              };
            },
          },
        });
        const bytes = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
        const { memoryBytes: allocated, ...receipt } = await decoder.finished;
        const oneMemory = lanes.length === opened && lanes.every((lane) => lane.memory === lanes[0]?.memory);
        const distinct = new Set(lanes.map(({ stack }) => stack)).size === lanes.length &&
          new Set(lanes.map(({ offset }) => offset)).size === lanes.length;
        results.push({
          delivery,
          opened,
          retired,
          direct,
          oneMemory,
          distinct,
          allocated,
          receipt,
          exact: bytes.length === expected.length && bytes.every((byte, i) => byte === expected[i]),
        });
      }
      return { results, reference, memoryBytes };
    }, { packed, body, variant });
    for (const result of proof.results) {
      const slots = result.delivery === "gzip" ? 1 : 3;
      expect(result).toMatchObject({
        opened: slots,
        retired: slots,
        direct: true,
        oneMemory: true,
        distinct: true,
        receipt: proof.reference,
        exact: true,
      });
      expect(result.allocated).toBeGreaterThan(proof.memoryBytes + slots * 1024 * 1024);
    }
  });
}

test("BZip2 retires every imported-memory Worker with verification pending", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const outcome = await page.evaluate(async (packed) => {
    const { createBzipDecoder } = await import(
      "/src/codec/bzip/mod.ts" as string
    ) as typeof import("../../src/codec/bzip/mod.ts");
    const { compileEmbeddedSharedWasm } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const { createBlobSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
    const module = await compileEmbeddedSharedWasm("scalar", "inline");
    const source = createBlobSource(new Blob([Uint8Array.from(atob(packed), (byte) => byte.charCodeAt(0))]));
    let opened = 0;
    let retired = 0;
    let posted = 0;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => release = resolve);
    const decoder = createBzipDecoder(source, {
      verificationWorker: {
        backend: "shared-wasm",
        module,
        workers: 3,
        createWorker() {
          opened++;
          const endpoint = new Worker("/tests/browser/fixtures/bzip-block.worker.ts?shared&silent", { type: "module" });
          return {
            addEventListener: endpoint.addEventListener.bind(endpoint),
            removeEventListener: endpoint.removeEventListener.bind(endpoint),
            postMessage(job: unknown, options?: Transferable[] | StructuredSerializeOptions) {
              endpoint.postMessage(job, Array.isArray(options) ? options : options?.transfer ?? []);
              if (++posted === 2) release();
            },
            terminate() {
              retired++;
              endpoint.terminate();
            },
          };
        },
      },
    });
    const reader = decoder.stream.getReader();
    const read = reader.read();
    await pending;
    await reader.cancel();
    const next = await read;
    const receipt = await decoder.finished;
    return { opened, retired, done: next.done, status: receipt.status, verified: receipt.verifiedBlocks };
  }, packed);
  expect(outcome).toMatchObject({ done: true, status: "cancelled", verified: 0 });
  expect(outcome.opened).toBeGreaterThanOrEqual(2);
  expect(outcome.retired).toBe(outcome.opened);
});
