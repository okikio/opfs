import { expect, test } from "@playwright/test";

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`parallel LZ4 owns disjoint shared ${variant} ${delivery} Wasm lanes`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const result = await page.evaluate(async ({ variant, delivery }) => {
        const { compileEmbeddedSharedWasm, compileSharedWasm, createSharedParallelLz4Decoder } = await import(
          "/src/native/shared.ts" as string
        ) as typeof import("../../src/native/shared.ts");
        const { hash32 } = await import(
          "/src/codec/lz4/block.ts" as string
        ) as typeof import("../../src/codec/lz4/block.ts");
        const response = await fetch("/tests/fixtures/lz4/parallel.json");
        if (!response.ok) throw new Error("Missing independent LZ4 fixture.");
        const fixture = await response.json() as typeof import("../fixtures/lz4/parallel.json");
        const wire = Uint8Array.from(atob(fixture.wire), (byte) => byte.charCodeAt(0));
        const asset = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/${asset}`))
          : await compileEmbeddedSharedWasm(variant, delivery);

        // Keep the independent oracle bytes, but raise the descriptor ceiling to exercise arena growth before startup.
        const grown = delivery === "raw";
        if (grown) {
          wire[5] = 0x70;
          wire[14] = (hash32(wire.subarray(4, 14)) >>> 8) & 255;
        }

        type Lane = {
          memory: WebAssembly.Memory;
          input: number;
          output: number;
          state: number;
          stack: number;
          tls: number;
          inputCapacity: number;
          outputCapacity: number;
        };
        const lanes: Lane[] = [];
        const order: number[] = [];
        let opened = 0;
        let retired = 0;
        let delayed: (() => void) | undefined;
        let laterReady = false;
        const source = new Blob([wire]).stream();
        const decoder = createSharedParallelLz4Decoder(source, {
          module,
          workers: grown ? 4 : 2,
          outputChunkBytes: 1871,
          replyTimeoutMs: 8000,
          createWorker() {
            const ordinal = opened++;
            const worker = new Worker("/tests/browser/fixtures/shared-lz4-block.worker.ts", { type: "module" });
            const listeners = new Map<EventListener, EventListener>();
            return {
              postMessage(message: unknown, options?: StructuredSerializeOptions | Transferable[]) {
                const transfer = Array.isArray(options) ? options : options?.transfer;
                if (transfer?.length) throw new Error("Shared Wasm must keep its allocated spans.");
                const { lane } = message as { lane?: Lane };
                if (lane) lanes.push(lane);
                worker.postMessage(message);
              },
              addEventListener(name: string, listener: EventListener) {
                if (name !== "message") {
                  worker.addEventListener(name, listener);
                  return;
                }
                const receive = (event: Event) => {
                  const { index } = (event as MessageEvent<{ index: number }>).data;
                  const block = ordinal === 0 && index === 1 ? 2 : ordinal;
                  const release = () => {
                    order.push(block);
                    listener(event);
                  };
                  if (block === 0 && !laterReady) {
                    delayed = release;
                    return;
                  }
                  release();
                  if (block === 1) {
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
        const chunks: Uint8Array[] = [];
        let owned = true;
        for await (const part of decoder.stream) {
          owned &&= part.buffer instanceof ArrayBuffer;
          chunks.push(part);
        }
        const bytes = await new Blob(chunks as Uint8Array<ArrayBuffer>[]).arrayBuffer();
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
        const receipt = await decoder.finished;
        const regions = lanes.flatMap((lane) => [
          { start: lane.input, end: lane.input + lane.inputCapacity },
          { start: lane.output, end: lane.output + lane.outputCapacity },
          { start: lane.state, end: lane.state + 8 },
          { start: lane.stack - 1024 * 1024, end: lane.stack },
        ]).sort((a, b) => a.start - b.start);
        return {
          opened,
          retired,
          order,
          lazy,
          owned,
          unlocked: !source.locked,
          oneMemory: lanes.every((lane) =>
            lane.memory === lanes[0]?.memory && lane.memory.buffer instanceof SharedArrayBuffer
          ),
          distinctTls: new Set(lanes.map((lane) => lane.tls)).size === lanes.length,
          disjoint: regions.every(({ start }, at) => at === 0 || start >= regions[at - 1]!.end),
          grewBeforePublish: (lanes[0]?.memory.buffer.byteLength ?? 0) > 16 * 1024 * 1024,
          verified: bytes.byteLength === fixture.decoded && hash === fixture.sha256,
          integrity: receipt.integrity,
          blocks: receipt.blocks,
          verifiedBlocks: receipt.verifiedBlocks,
        };
      }, { variant, delivery });
      const grown = delivery === "raw";
      expect(result).toMatchObject({
        opened: grown ? 3 : 2,
        retired: grown ? 3 : 2,
        lazy: true,
        owned: true,
        unlocked: true,
        oneMemory: true,
        distinctTls: true,
        disjoint: true,
        grewBeforePublish: grown,
        verified: true,
        integrity: "checksum-verified",
        blocks: 3,
        verifiedBlocks: 3,
      });
      if (grown) {
        expect(result.order).toHaveLength(3);
        expect(result.order.indexOf(0)).toBeGreaterThan(result.order.indexOf(1));
      } else {
        expect(result.order).toEqual([1, 0, 2]);
      }
    });
  }
}

test("shared LZ4 block pool admits bytes before dispatch and retires all pending lanes", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const result = await page.evaluate(async () => {
    const { compileEmbeddedSharedWasm, createSharedParallelLz4Decoder } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const { createFormatLedger } = await import(
      "/src/codec/lz4/mod.ts" as string
    ) as typeof import("../../src/codec/lz4/mod.ts");
    const response = await fetch("/tests/fixtures/lz4/parallel.json");
    if (!response.ok) throw new Error("Missing independent LZ4 fixture.");
    const { wire } = await response.json() as typeof import("../fixtures/lz4/parallel.json");
    const bytes = Uint8Array.from(atob(wire), (byte) => byte.charCodeAt(0));
    const module = await compileEmbeddedSharedWasm();
    const results = [];
    for (const mode of ["budget", "cancel", "abort", "timeout"]) {
      const ledger = createFormatLedger(mode === "budget" ? { maxDecodedBytes: 65536 } : {});
      let retired = 0;
      let posted = 0;
      let ready!: () => void;
      const both = new Promise<void>((resolve) => ready = resolve);
      const abort = new AbortController();
      const source = new Blob([bytes]).stream();
      const decoder = createSharedParallelLz4Decoder(source, {
        module,
        ledger,
        signal: abort.signal,
        replyTimeoutMs: mode === "timeout" ? 250 : 8000,
        createWorker() {
          const suffix = mode === "budget" ? "" : "?silent";
          const worker = new Worker(`/tests/browser/fixtures/shared-lz4-block.worker.ts${suffix}`, { type: "module" });
          return {
            addEventListener: worker.addEventListener.bind(worker),
            removeEventListener: worker.removeEventListener.bind(worker),
            postMessage(message: unknown) {
              posted++;
              const { capacity } = message as { capacity: number };
              if (ledger.inspect().decodedBytes !== posted * capacity) throw new Error("Unadmitted block dispatch.");
              worker.postMessage(message);
              if (posted === 2) ready();
            },
            terminate() {
              retired++;
              worker.terminate();
            },
          };
        },
      });
      const reader = decoder.stream.getReader();
      if (mode === "budget") {
        const first = await reader.read();
        if (first.value?.length !== 65536) throw new Error("The admitted prefix was lost.");
      }
      const read = Promise.allSettled([reader.read(), decoder.finished] as const);
      if (mode === "cancel" || mode === "abort") {
        await both;
        if (mode === "cancel") await reader.cancel();
        else abort.abort(new Error("Stopped by caller."));
      }
      const [first, finish] = await read;
      reader.releaseLock();
      const describe = (reason: { code?: string; message: string }) => reason.code ?? reason.message;
      results.push({
        mode,
        retired,
        posted,
        unlocked: !source.locked,
        read: first.status === "fulfilled" ? first.value.done : describe(first.reason),
        finish: finish.status === "fulfilled" ? finish.value.status : describe(finish.reason),
      });
    }
    return results;
  });
  expect(result).toEqual([
    { mode: "budget", retired: 1, posted: 1, unlocked: true, read: "budget-exceeded", finish: "budget-exceeded" },
    { mode: "cancel", retired: 2, posted: 2, unlocked: true, read: true, finish: "cancelled" },
    { mode: "abort", retired: 2, posted: 2, unlocked: true, read: "Stopped by caller.", finish: "Stopped by caller." },
    {
      mode: "timeout",
      retired: 2,
      posted: 2,
      unlocked: true,
      read: "The shared LZ4 block Worker did not reply in time.",
      finish: "The shared LZ4 block Worker did not reply in time.",
    },
  ]);
});

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`LZ4 sequences reuse shared ${variant} ${delivery} Wasm lanes for larger blocks`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const observed = await page.evaluate(async ({ variant, delivery }) => {
        const { compileEmbeddedSharedWasm, compileSharedWasm, createSharedParallelLz4SequenceDecoder } = await import(
          "/src/native/shared.ts" as string
        ) as typeof import("../../src/native/shared.ts");
        const [small, fixtures] = await Promise.all([
          fetch("/tests/fixtures/lz4/parallel.json").then((response) =>
            response.json() as Promise<typeof import("../fixtures/lz4/parallel.json")>
          ),
          fetch("/tests/fixtures/lz4/independent.json").then((response) =>
            response.json() as Promise<typeof import("../fixtures/lz4/independent.json")>
          ),
        ]);
        const asset = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/${asset}`))
          : await compileEmbeddedSharedWasm(variant, delivery);
        const toBytes = (encoded: string) => Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
        const wire = toBytes(small.wire);
        const skip = Uint8Array.of(0x5a, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3);
        const linked = fixtures.frames.dependent;
        const linkedWire = toBytes(linked.archive);
        const large = delivery === "raw" ? fixtures.frames.block7 : fixtures.frames.block6;
        const source = new Blob([wire, wire, skip, linkedWire, toBytes(large.archive)]).stream();
        let opened = 0, retired = 0, posted = 0;
        const lanes: {
          memory: WebAssembly.Memory;
          inputCapacity: number;
          outputCapacity: number;
        }[] = [];
        const decoder = createSharedParallelLz4SequenceDecoder(source, {
          module,
          maxFrames: 5,
          maxInputChunkBytes: 128 * 1024,
          ...(delivery === "raw" ? {} : { maxBlockBytes: 1024 * 1024 }),
          createWorker() {
            opened++;
            const worker = new Worker("/tests/browser/fixtures/shared-lz4-block.worker.ts", { type: "module" });
            return {
              addEventListener: worker.addEventListener.bind(worker),
              removeEventListener: worker.removeEventListener.bind(worker),
              postMessage(message: unknown) {
                posted++;
                const { lane } = message as { lane?: (typeof lanes)[number] };
                if (lane) lanes.push(lane);
                worker.postMessage(message);
              },
              terminate() {
                retired++;
                worker.terminate();
              },
            };
          },
        });
        const lazy = opened === 0 && !source.locked;
        const out = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
        const hashes = await Promise.all([0, small.decoded].map(async (offset) => {
          const digest = await crypto.subtle.digest("SHA-256", out.subarray(offset, offset + small.decoded));
          return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
        }));
        const middle = toBytes(linked.body);
        const last = toBytes(large.body);
        const matchAt = (bytes: Uint8Array, at: number) => bytes.every((byte, index) => out[at + index] === byte);
        return {
          lazy,
          opened,
          retired,
          posted,
          unlocked: !source.locked,
          sameMemory: lanes.length === 2 &&
            lanes.every((lane) => lane.memory === lanes[0]!.memory && lane.memory.buffer instanceof SharedArrayBuffer),
          caps: lanes.map((lane) => [lane.inputCapacity, lane.outputCapacity]),
          output: hashes.every((hash) => hash === small.sha256) &&
            matchAt(middle, 2 * small.decoded) && matchAt(last, 2 * small.decoded + middle.length) &&
            out.length === 2 * small.decoded + middle.length + last.length,
          receipt: await decoder.finished,
        };
      }, { variant, delivery });
      const ceiling = delivery === "raw" ? 4 * 1024 * 1024 : 1024 * 1024;
      expect(observed).toMatchObject({
        lazy: true,
        opened: 2,
        retired: 2,
        posted: 7,
        unlocked: true,
        sameMemory: true,
        caps: [[ceiling, ceiling], [ceiling, ceiling]],
        output: true,
        receipt: { status: "complete", frames: 4, verifiedFrames: 4, skippedFrames: 1, skippedBytes: 3 },
      });
    });
  }
}

test("a shared Wasm LZ4 sequence retires its reused arena on late refusal or cancellation", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const runs = await page.evaluate(async () => {
    const { compileEmbeddedSharedWasm, createSharedParallelLz4SequenceDecoder } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const fixture = await fetch("/tests/fixtures/lz4/parallel.json").then((response) =>
      response.json() as Promise<typeof import("../fixtures/lz4/parallel.json")>
    );
    const wire = Uint8Array.from(atob(fixture.wire), (char) => char.charCodeAt(0));
    const fixtures = await fetch("/tests/fixtures/lz4/independent.json").then((response) =>
      response.json() as Promise<typeof import("../fixtures/lz4/independent.json")>
    );
    const larger = Uint8Array.from(atob(fixtures.frames.block6.archive), (char) => char.charCodeAt(0));
    const module = await compileEmbeddedSharedWasm();
    const runs = [];
    for (const mode of ["limit", "block cap", "footer", "cancel"] as const) {
      const late = mode === "block cap" ? larger : wire.slice();
      if (mode === "footer") late[late.length - 1] = late[late.length - 1]! ^ 1;
      const source = new Blob([wire, late]).stream();
      let opened = 0, retired = 0, posted = 0;
      const stalled = Promise.withResolvers<void>();
      const decoded = createSharedParallelLz4SequenceDecoder(source, {
        module,
        maxBlockBytes: 65536,
        maxFrames: mode === "limit" ? 1 : 2,
        createWorker() {
          opened++;
          const worker = new Worker("/tests/browser/fixtures/shared-lz4-block.worker.ts", { type: "module" });
          return {
            addEventListener: worker.addEventListener.bind(worker),
            removeEventListener: worker.removeEventListener.bind(worker),
            postMessage(message: unknown) {
              if (++posted > 3 && mode === "cancel") stalled.resolve();
              else worker.postMessage(message);
            },
            terminate() {
              retired++;
              worker.terminate();
            },
          };
        },
      });
      const reader = decoded.stream.getReader();
      let outputBytes = 0;
      const output = async () => {
        try {
          while (true) {
            const next = await reader.read();
            if (next.done) return;
            outputBytes += next.value.length;
          }
        } finally {
          reader.releaseLock();
        }
      };
      const result = Promise.allSettled([output(), decoded.finished] as const);
      if (mode === "cancel") {
        await stalled.promise;
        await reader.cancel("late cancellation");
      }
      const [stream, receipt] = await result;
      runs.push({
        mode,
        opened,
        retired,
        posted,
        outputBytes,
        unlocked: !source.locked,
        stream: stream.status === "rejected" ? stream.reason.code : stream.status,
        finish: receipt.status === "rejected" ? receipt.reason.code : receipt.value.status,
        frames: receipt.status === "fulfilled" ? receipt.value.verifiedFrames : undefined,
      });
    }
    return { runs, decoded: fixture.decoded };
  });
  expect(runs.runs).toEqual([
    {
      mode: "limit",
      opened: 2,
      retired: 2,
      posted: 3,
      outputBytes: runs.decoded,
      unlocked: true,
      stream: "budget-exceeded",
      finish: "budget-exceeded",
    },
    {
      mode: "block cap",
      opened: 2,
      retired: 2,
      posted: 3,
      outputBytes: runs.decoded,
      unlocked: true,
      stream: "budget-exceeded",
      finish: "budget-exceeded",
    },
    {
      mode: "footer",
      opened: 2,
      retired: 2,
      posted: 6,
      outputBytes: 2 * runs.decoded,
      unlocked: true,
      stream: "checksum-mismatch",
      finish: "checksum-mismatch",
    },
    {
      mode: "cancel",
      opened: 2,
      retired: 2,
      posted: expect.any(Number),
      outputBytes: runs.decoded,
      unlocked: true,
      stream: "fulfilled",
      finish: "cancelled",
      frames: 1,
    },
  ]);
  expect(runs.runs[3]!.posted).toBeGreaterThan(3);
});
