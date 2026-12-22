import { expect, test } from "@playwright/test";

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`LZ4 writes ordered blocks in shared ${variant} ${delivery} Wasm memory`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const observed = await page.evaluate(async ({ variant, delivery }) => {
        const { createLz4Encoder, createLz4Decoder } = await import(
          "/src/codec/lz4/mod.ts" as string
        ) as typeof import("../../src/codec/lz4/mod.ts");
        const { compileEmbeddedSharedWasm, compileSharedWasm, createSharedParallelLz4Encoder } = await import(
          "/src/native/shared.ts" as string
        ) as typeof import("../../src/native/shared.ts");
        const asset = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/${asset}`))
          : await compileEmbeddedSharedWasm(variant, delivery);
        // Exercise arena growth for the raw delivery. Two full blocks start both lanes before the final short block.
        const blockBytes = delivery === "raw" ? 4194304 : 65536;
        let random = 0x9fb8a4c3;
        const plain = Uint8Array.from({ length: 2 * blockBytes + 19 }, (_, i) => {
          if (i < blockBytes) return i & 15;
          if (i >= 2 * blockBytes) return 7;
          random ^= random << 13;
          random ^= random >>> 17;
          random ^= random << 5;
          return random;
        });
        const open = (body: Uint8Array) => {
          let offset = 0;
          return new ReadableStream<Uint8Array>({
            pull(controller) {
              if (offset === body.length) return controller.close();
              const end = Math.min(offset + 65536, body.length);
              controller.enqueue(body.subarray(offset, end));
              offset = end;
            },
          }, { highWaterMark: 0 });
        };
        const source = open(plain);
        const local = createLz4Encoder(open(plain), { blockBytes, contentSize: plain.length });
        const expected = new Uint8Array(await new Response(local.stream).arrayBuffer());

        type LaneType = {
          memory: WebAssembly.Memory;
          stack: number;
          input: number;
          output: number;
          state: number;
          receipt: number;
          scratch: number;
        };
        const lanes: LaneType[] = [];
        const order: number[] = [];
        let opened = 0;
        let retired = 0;
        let laterReady = false;
        let delayed: (() => void) | undefined;
        const writer = createSharedParallelLz4Encoder(source, {
          module,
          blockBytes,
          contentSize: plain.length,
          createWorker() {
            const ordinal = opened++;
            const worker = new Worker("/tests/browser/fixtures/shared-lz4-write.worker.ts", { type: "module" });
            const listeners = new Map<EventListener, EventListener>();
            return {
              postMessage(message: unknown) {
                const { lane } = message as { lane?: LaneType };
                if (lane) lanes.push(lane);
                worker.postMessage(message);
              },
              addEventListener(name: string, listener: EventListener) {
                if (name !== "message") return worker.addEventListener(name, listener);
                const receive = (event: Event) => {
                  const { index } = (event as MessageEvent<{ index: number }>).data;
                  const block = index * 2 + ordinal;
                  const deliver = () => {
                    order.push(block);
                    listener(event);
                  };
                  if (block === 0 && !laterReady) {
                    delayed = deliver;
                    return;
                  }
                  deliver();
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
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        let owned = true;
        for await (const chunk of writer.stream) {
          owned &&= chunk.buffer instanceof ArrayBuffer;
          chunks.push(chunk as Uint8Array<ArrayBuffer>);
        }
        const frame = new Uint8Array(await new Blob(chunks).arrayBuffer());
        const decoder = createLz4Decoder(open(frame));
        const decoded = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
        const spans = lanes.flatMap((lane) => [
          { at: lane.stack - 1048576, length: 1048576 },
          { at: lane.input, length: blockBytes },
          { at: lane.output, length: blockBytes },
          { at: lane.state, length: 8 },
          { at: lane.receipt, length: 4 },
          { at: lane.scratch, length: 65536 },
        ]).sort((a, b) => a.at - b.at);
        const result = await writer.finished;
        return {
          lazy,
          opened,
          retired,
          order,
          owned,
          oneMemory: lanes.length === 2 && lanes.every((lane) => lane.memory === lanes[0]!.memory),
          shared: lanes[0]?.memory.buffer instanceof SharedArrayBuffer,
          memoryBytes: lanes[0]?.memory.buffer.byteLength ?? 0,
          disjoint: spans.every((span, i) => i === 0 || span.at >= spans[i - 1]!.at + spans[i - 1]!.length),
          exact: frame.length === expected.length && frame.every((byte, i) => byte === expected[i]),
          decoded: decoded.length === plain.length && decoded.every((byte, i) => byte === plain[i]),
          integrity: (await decoder.finished).integrity,
          result,
          unlocked: !source.locked,
        };
      }, { variant, delivery });
      expect(observed).toMatchObject({
        lazy: true,
        opened: 2,
        retired: 2,
        order: [1, 0, 2],
        owned: true,
        oneMemory: true,
        shared: true,
        disjoint: true,
        exact: true,
        decoded: true,
        unlocked: true,
        integrity: "checksum-verified",
        result: { status: "complete", compressedBlocks: 2, storedBlocks: 1 },
      });
      if (delivery === "raw") expect(observed.memoryBytes).toBeGreaterThan(16 * 1024 * 1024);
    });
  }
}

test("shared LZ4 writing retires pending lanes and refuses work above the budget", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const observed = await page.evaluate(async () => {
    const { compileEmbeddedSharedWasm, createSharedParallelLz4Encoder } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const module = await compileEmbeddedSharedWasm();
    const block = new Uint8Array(65536).fill(6);
    const outcomes = [];
    for (const mode of ["cancel", "budget", "timeout"] as const) {
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(block);
          controller.enqueue(block);
          controller.close();
        },
      });
      let opened = 0;
      let retired = 0;
      let sent = 0;
      const started = Promise.withResolvers<void>();
      const writer = createSharedParallelLz4Encoder(source, {
        module,
        ...(mode === "budget" ? { maxDecodedBytes: block.length } : {}),
        ...(mode === "timeout" ? { replyTimeoutMs: 100 } : {}),
        createWorker() {
          opened++;
          const worker = new Worker(
            `/tests/browser/fixtures/shared-lz4-write.worker.ts${mode === "budget" ? "" : "?silent"}`,
            { type: "module" },
          );
          return {
            addEventListener: worker.addEventListener.bind(worker),
            removeEventListener: worker.removeEventListener.bind(worker),
            postMessage(message: unknown) {
              worker.postMessage(message);
              sent++;
              started.resolve();
            },
            terminate() {
              retired++;
              worker.terminate();
            },
          };
        },
      });
      const reader = writer.stream.getReader();
      await reader.read(); // Header.
      const pending = reader.read();
      const first = pending.then((r) => r.done ? "done" : "block", () => "failed");
      if (mode === "cancel") {
        await started.promise;
        await reader.cancel();
      }
      const returned = await first;
      if (mode === "budget") await reader.read().catch(() => {});
      const terminal = await writer.finished.then(
        (receipt) => receipt.status,
        (reason: { code?: string; message?: string }) => reason.code ?? reason.message,
      );
      reader.releaseLock();
      outcomes.push({ mode, opened, retired, sent, returned, terminal, unlocked: !source.locked });
    }
    return outcomes;
  });
  expect(observed).toEqual([
    {
      mode: "cancel",
      opened: expect.any(Number),
      retired: observed[0]!.opened,
      sent: observed[0]!.opened,
      returned: "done",
      terminal: "cancelled",
      unlocked: true,
    },
    { mode: "budget", opened: 1, retired: 1, sent: 1, returned: "block", terminal: "budget-exceeded", unlocked: true },
    {
      mode: "timeout",
      opened: 2,
      retired: 2,
      sent: 2,
      returned: "failed",
      terminal: "The shared LZ4 encode block Worker did not reply in time.",
      unlocked: true,
    },
  ]);
  expect(observed[0]!.opened).toBeGreaterThan(0);
});

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    for (const blockMode of ["independent", "linked"] as const) {
      test(`shared ${variant} ${delivery} Wasm writer uses ${blockMode} preset history`, async ({ page }) => {
        await page.goto("/tests/browser/fixtures/xz.html");
        const observed = await page.evaluate(async ({ variant, delivery, blockMode }) => {
          const { createLz4Encoder, createLz4Decoder } = await import(
            "/src/codec/lz4/mod.ts" as string
          ) as typeof import("../../src/codec/lz4/mod.ts");
          const { compileEmbeddedSharedWasm, compileSharedWasm, createSharedParallelLz4Encoder } = await import(
            "/src/native/shared.ts" as string
          ) as typeof import("../../src/native/shared.ts");
          const asset = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
          const module = delivery === "raw"
            ? await compileSharedWasm(await fetch(`/src/native/shared/${asset}`))
            : await compileEmbeddedSharedWasm(variant, delivery);
          const corpus: typeof import("../fixtures/lz4/dictionary.json")["default"] = await (
            await fetch("/tests/fixtures/lz4/dictionary.json")
          ).json();
          const decode = (value: string) => Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
          const { linkedWritePlain } = await import(
            "/tests/harness/lz4-linked-write.ts" as string
          ) as typeof import("../harness/lz4-linked-write.ts");
          const sample = decode(corpus.plain);
          const plain = blockMode === "linked"
            ? linkedWritePlain()
            : Uint8Array.from({ length: 4 * 65536 + sample.length }, (_, i) => sample[i % sample.length]!);
          const dictionary = blockMode === "linked" ? plain.slice(3, 515) : decode(corpus.dictionary);
          const options = {
            blockMode,
            dictionary: { bytes: dictionary, id: 0 },
            contentSize: plain.length,
            maxInputChunkBytes: plain.length,
          };
          const baseline = createLz4Encoder(new Blob([plain]).stream(), options);
          const expected = new Uint8Array(await new Response(baseline.stream).arrayBuffer());
          type Lane = {
            readonly memory: WebAssembly.Memory;
            readonly input: number;
            readonly output: number;
            readonly scratch: number;
            readonly preset?: { readonly address: number; readonly bytes: number };
            readonly linkedHistory?: number;
          };
          const lanes: Lane[] = [];
          let retired = 0;
          const writer = createSharedParallelLz4Encoder(new Blob([plain]).stream(), {
            ...options,
            module,
            createWorker() {
              const worker = new Worker("/tests/browser/fixtures/shared-lz4-write.worker.ts", { type: "module" });
              return {
                addEventListener: worker.addEventListener.bind(worker),
                removeEventListener: worker.removeEventListener.bind(worker),
                postMessage(message) {
                  const { lane } = message as { lane?: Lane };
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
          const packets = [];
          for await (const part of writer.stream) packets.push(new Uint8Array(part));
          const wire = new Uint8Array(await new Blob(packets).arrayBuffer());
          const before = lanes[0]!;
          const reader = createLz4Decoder(new Blob([wire]).stream(), {
            dictionary: () => dictionary,
            maxInputChunkBytes: wire.length,
          });
          const actual = new Uint8Array(await new Response(reader.stream).arrayBuffer());
          const separated = (lane: Lane, address: number, size: number) =>
            [lane.input, lane.output, lane.scratch].every((start) =>
              start >= address + size || start + 65536 <= address
            );
          const windows = lanes.length === 2 && lanes.every((lane) => lane.memory === before.memory) &&
            (blockMode === "linked"
              ? lanes.every((lane) =>
                lane.preset === undefined && lane.linkedHistory !== undefined &&
                new DataView(lane.memory.buffer, lane.linkedHistory, 4).getUint32(0, true) === 65536 &&
                lanes.every((other) => separated(other, lane.linkedHistory!, 65540))
              ) && Math.abs(lanes[0]!.linkedHistory! - lanes[1]!.linkedHistory!) >= 65540
              : before.preset !== undefined &&
                lanes.every((lane) =>
                  lane.preset?.address === before.preset?.address &&
                  lane.preset?.bytes === dictionary.length && separated(lane, before.preset!.address, dictionary.length)
                ) &&
                new Uint8Array(before.memory.buffer, before.preset.address, dictionary.length)
                  .every((value, index) => value === dictionary[index]));
          return {
            retired,
            windows,
            parity: expected.length === wire.length && expected.every((value, i) => value === wire[i]),
            exact: plain.length === actual.length && actual.every((value, i) => value === plain[i]),
            blocks: (await writer.finished).compressedBlocks,
            dictionaryId: (await reader.finished).header?.dictionaryId,
            independent: (await reader.finished).header?.independent,
          };
        }, { variant, delivery, blockMode });
        expect(observed).toEqual({
          retired: 2,
          windows: true,
          parity: true,
          exact: true,
          blocks: 5,
          dictionaryId: 0,
          independent: blockMode === "independent",
        });
      });
    }
  }
}
