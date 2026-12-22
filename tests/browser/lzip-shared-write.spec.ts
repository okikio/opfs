import { expect, test } from "@playwright/test";

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`Lzip writes ordered shared Wasm members with ${variant} ${delivery}`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const result = await page.evaluate(async ({ variant, delivery }) => {
        const { compileSharedWasm, compileEmbeddedSharedWasm, writeSharedLzip } = await import(
          "/src/native/shared.ts" as string
        ) as typeof import("#src/native/shared.ts");
        const { readLzipBuffered } = await import(
          "/src/archive/lzip/mod.ts" as string
        ) as typeof import("#src/archive/lzip/mod.ts");
        const expected = new Uint8Array(
          await (await fetch("/crates/core/tests/fixtures/lzip/writer.lz")).arrayBuffer(),
          0,
          39,
        );
        const stem = variant === "scalar" ? "opfs" : "opfs-simd";
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/${stem}.wasm`))
          : await compileEmbeddedSharedWasm(variant, delivery);
        const input = Uint8Array.of(0, 128, 255, 3, 4, 5, 6, 7, 8);
        const borrowed = new Uint8Array(3);
        const memories: WebAssembly.Memory[] = [];
        const offsets: number[] = [];
        const replies: number[] = [];
        const second = Promise.withResolvers<void>();
        let opened = 0;
        let retired = 0;
        const members = await Array.fromAsync(writeSharedLzip(
          {
            size: input.length,
            stability: "caller",
            async read(offset, length) {
              offsets.push(offset);
              borrowed.set(input.subarray(offset, offset + length));
              return borrowed;
            },
          },
          {
            module,
            memberBytes: 3,
            workers: 2,
            createWorker() {
              const slot = opened++;
              const worker = new Worker("/tests/browser/fixtures/shared-lzip-write.worker.ts", { type: "module" });
              const events = new EventTarget();
              worker.addEventListener("message", ({ data }) => {
                const forward = () => {
                  replies.push(slot);
                  events.dispatchEvent(new MessageEvent("message", { data }));
                };
                if (slot === 0 && data.index === 0) void second.promise.then(forward);
                else {
                  forward();
                  second.resolve();
                }
              });
              worker.addEventListener("error", () => events.dispatchEvent(new Event("error")));
              return {
                addEventListener: events.addEventListener.bind(events),
                removeEventListener: events.removeEventListener.bind(events),
                postMessage(job: { lane?: { memory: WebAssembly.Memory } }) {
                  if (job.lane) memories.push(job.lane.memory);
                  worker.postMessage(job);
                },
                terminate() {
                  retired++;
                  worker.terminate();
                },
              };
            },
          },
        ));
        return {
          offsets,
          replies,
          opened,
          retired,
          oneMemory: memories.length === 2 && memories[0] === memories[1] &&
            memories[0]!.buffer instanceof SharedArrayBuffer,
          owned: members.every((bytes) => bytes.buffer instanceof ArrayBuffer),
          firstExact: members[0]?.length === expected.length &&
            members[0].every((byte, index) => byte === expected[index]),
          plaintext: (await Promise.all(members.map((member) => readLzipBuffered(member)))).map((part) =>
            Array.from(part)
          ),
        };
      }, { variant, delivery });
      expect(result).toEqual({
        offsets: [0, 3, 6],
        replies: [1, 0, 0],
        opened: 2,
        retired: 2,
        oneMemory: true,
        owned: true,
        firstExact: true,
        plaintext: [[0, 128, 255], [3, 4, 5], [6, 7, 8]],
      });
    });
  }
}

test("Lzip shared writers retire after limits, cancellation, and iterator close", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const results = await page.evaluate(async () => {
    const { compileEmbeddedSharedWasm, writeSharedLzip } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("#src/native/shared.ts");
    const { createByteSource } = await import("/src/source.ts" as string) as typeof import("#src/source.ts");
    const { readLzipBuffered } = await import(
      "/src/archive/lzip/mod.ts" as string
    ) as typeof import("#src/archive/lzip/mod.ts");
    const module = await compileEmbeddedSharedWasm("simd");
    const outcomes: Record<string, { opened: number; retired: number; observed: string }> = {};
    for (const name of ["budget", "abort", "read-stalled", "return", "return-stalled", "empty", "arena"]) {
      const controller = new AbortController();
      const reading = Promise.withResolvers<void>();
      const delayed = Promise.withResolvers<Uint8Array>();
      const bothStarted = Promise.withResolvers<void>();
      let opened = 0;
      let retired = 0;
      const source = createByteSource(
        name === "empty" ? new Uint8Array() : Uint8Array.of(0, 128, 255, 0, 128, 255),
      );
      const members = writeSharedLzip(
        name === "arena"
          ? { size: 16 << 20, stability: "caller", read: () => Promise.reject(new Error("Unexpected read")) }
          : {
            ...source,
            read(offset, length, options) {
              if ((name === "abort" || name === "read-stalled" || name === "return-stalled") && offset === 3) {
                reading.resolve();
                return delayed.promise;
              }
              return source.read(offset, length, options);
            },
          },
        {
          module,
          memberBytes: name === "arena" ? 8 << 20 : 3,
          signal: controller.signal,
          ...(name === "budget" ? { maxOutputBytes: 77 } : {}),
          ...(name === "arena" ? { maxOutputBytes: 128 << 20 } : {}),
          createWorker() {
            const slot = opened++;
            if (opened === 2) bothStarted.resolve();
            const worker = new Worker("/tests/browser/fixtures/shared-lzip-write.worker.ts", { type: "module" });
            const events = new EventTarget();
            worker.addEventListener("message", ({ data }) => {
              if (name === "read-stalled") {
                void reading.promise.then(() => events.dispatchEvent(new MessageEvent("message", { data: {} })));
              } else if (slot === 0 && (name === "budget" || name === "return")) {
                void bothStarted.promise.then(() => events.dispatchEvent(new MessageEvent("message", { data })));
              } else if (slot === 0 && name === "return-stalled") {
                void reading.promise.then(() => events.dispatchEvent(new MessageEvent("message", { data })));
              } else events.dispatchEvent(new MessageEvent("message", { data }));
            });
            worker.addEventListener("error", () => events.dispatchEvent(new Event("error")));
            return {
              addEventListener: events.addEventListener.bind(events),
              removeEventListener: events.removeEventListener.bind(events),
              postMessage: worker.postMessage.bind(worker),
              terminate() {
                retired++;
                worker.terminate();
              },
            };
          },
        },
      );
      let observed = "";
      try {
        const first = members.next();
        if (name === "abort") {
          await reading.promise;
          controller.abort(new Error("Stopped Lzip write"));
        }
        const { value, done } = await first;
        if (done) throw new Error("Expected one Lzip member");
        if (name === "return" || name === "return-stalled") {
          observed = (await members.return(undefined)).done ? "closed" : "open";
        } else {
          if (name === "empty") observed = `empty ${(await readLzipBuffered(value)).length}`;
          if (!(await members.next()).done) throw new Error("Unexpected second member");
        }
      } catch (reason) {
        observed = reason instanceof Error ? reason.message : String(reason);
      } finally {
        // The operation has already settled even when its source deferred this read.
        delayed.resolve(Uint8Array.of(0, 128, 255));
      }
      outcomes[name] = { opened, retired, observed };
    }
    return outcomes;
  });
  expect(results).toEqual({
    budget: { opened: 2, retired: 2, observed: "Output byte limit exceeded." },
    abort: { opened: 1, retired: 1, observed: "Stopped Lzip write" },
    "read-stalled": {
      opened: 1,
      retired: 1,
      observed: expect.stringContaining("Invalid shared Lzip writer Worker reply"),
    },
    return: { opened: 2, retired: 2, observed: "closed" },
    "return-stalled": { opened: 1, retired: 1, observed: "closed" },
    empty: { opened: 1, retired: 1, observed: "empty 0" },
    arena: { opened: 0, retired: 0, observed: expect.stringContaining("shared Wasm memory ceiling") },
  });
});
