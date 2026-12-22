import { expect, test } from "@playwright/test";

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip", "gzip-ascii85"] as const) {
    test(`Lzip reuses ordered shared Wasm lanes for ${variant} ${delivery}`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const result = await page.evaluate(async ({ variant, delivery }) => {
        const { compileSharedWasm, compileEmbeddedSharedWasm, readSharedLzipBatch } = await import(
          "/src/native/shared.ts" as string
        ) as typeof import("#src/native/shared.ts");
        const archive = new Uint8Array(
          await (await fetch("/crates/core/tests/fixtures/lzip/concatenated.lz")).arrayBuffer(),
        );
        const stem = variant === "scalar" ? "opfs" : "opfs-simd";
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/${stem}.wasm`))
          : await compileEmbeddedSharedWasm(variant, delivery);
        const shared: WebAssembly.Memory[] = [];
        const replies: number[] = [];
        const offsets: number[] = [];
        const later = Promise.withResolvers<void>();
        let retired = 0;
        let opened = 0;
        // Each next read overwrites the previous result's backing store.
        const borrowed = new Uint8Array(81);
        const bytes = await readSharedLzipBatch(
          {
            size: archive.length,
            stability: "caller",
            async read(offset, length) {
              if (length > 20) offsets.push(offset);
              borrowed.set(archive.subarray(offset, offset + length));
              return borrowed.subarray(0, length);
            },
          },
          [1, 0, 1],
          {
            module,
            workers: 2,
            createWorker() {
              const slot = opened++;
              const worker = new Worker("/tests/browser/fixtures/shared-lzip.worker.ts", { type: "module" });
              const events = new EventTarget();
              worker.addEventListener("message", ({ data }) => {
                const forward = () => {
                  replies.push(slot);
                  events.dispatchEvent(new MessageEvent("message", { data }));
                };
                if (slot === 0 && data.index === 0) void later.promise.then(forward);
                else {
                  forward();
                  later.resolve();
                }
              });
              worker.addEventListener("error", () => events.dispatchEvent(new Event("error")));
              return {
                addEventListener: events.addEventListener.bind(events),
                removeEventListener: events.removeEventListener.bind(events),
                postMessage(job: { lane?: { memory: WebAssembly.Memory } }) {
                  if (job.lane) shared.push(job.lane.memory);
                  worker.postMessage(job);
                },
                terminate() {
                  retired++;
                  worker.terminate();
                },
              };
            },
          },
        );
        const text = new TextDecoder();
        return {
          outputs: bytes.map((value) => text.decode(value)),
          replies,
          offsets,
          opened,
          retired,
          oneMemory: shared.length === 2 && shared[0] === shared[1] && shared[0]!.buffer instanceof SharedArrayBuffer,
        };
      }, { variant, delivery });
      const first = "Lzip independent fixture\n";
      const second = "Second member with a distinct dictionary code.\n";
      expect(result).toEqual({
        outputs: [second, first, second],
        replies: [1, 0, 0],
        offsets: [60, 0, 60],
        opened: 2,
        retired: 2,
        oneMemory: true,
      });
    });
  }
}

test("Lzip rejects failed batches and retires Workers when a source ignores cancellation", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const result = await page.evaluate(async () => {
    const { compileEmbeddedSharedWasm, readSharedLzipBatch } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("#src/native/shared.ts");
    const { createByteSource } = await import("/src/source.ts" as string) as typeof import("#src/source.ts");
    const root = "/crates/core/tests/fixtures/lzip";
    const archive = new Uint8Array(await (await fetch(`${root}/concatenated.lz`)).arrayBuffer());
    const empty = new Uint8Array(await (await fetch(`${root}/empty.lz`)).arrayBuffer());
    const module = await compileEmbeddedSharedWasm("simd");
    const outcomes: { name: string; error?: string; retired: number; opened: number }[] = [];
    for (const name of ["crc", "crc-stalled", "abort", "budget", "arena", "empty"]) {
      const controller = new AbortController();
      const delayed = Promise.withResolvers<Uint8Array>();
      const reading = Promise.withResolvers<void>();
      let retired = 0;
      let opened = 0;
      const input = name === "empty" ? empty : archive.slice();
      if (name === "crc") input[121] = input[121]! ^ 1;
      if (name === "crc-stalled") input[40] = input[40]! ^ 1;
      if (name === "arena") {
        const trailer = new DataView(input.buffer);
        trailer.setBigUint64(44, 64n << 20n, true);
        trailer.setBigUint64(125, 64n << 20n, true);
      }
      const source = createByteSource(input);
      const batch = readSharedLzipBatch(
        {
          ...source,
          read(offset, length, options) {
            if ((name === "abort" || name === "crc-stalled") && offset === 60 && length === 81) {
              reading.resolve();
              return delayed.promise;
            }
            return source.read(offset, length, options);
          },
        },
        name === "empty" ? [0] : [0, 1],
        {
          module,
          signal: controller.signal,
          maxOutputBytes: name === "arena" ? 128 << 20 : name === "budget" ? 46 : 100,
          maxDecodedBytes: name === "arena" ? 128 << 20 : 100,
          createWorker() {
            opened++;
            const worker = new Worker("/tests/browser/fixtures/shared-lzip.worker.ts", { type: "module" });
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
        },
      );
      if (name === "abort") {
        await reading.promise;
        controller.abort(new Error("stop Lzip"));
      }
      try {
        const output = await batch;
        if (name !== "empty" || output.length !== 1 || output[0]!.length !== 0) {
          throw new Error("Unexpected successful Lzip batch.");
        }
        outcomes.push({ name, retired, opened });
      } catch (reason) {
        outcomes.push({ name, error: String(reason), retired, opened });
      } finally {
        delayed.resolve(input.subarray(60));
      }
    }
    return outcomes;
  });
  expect(result).toEqual([
    { name: "crc", error: expect.stringContaining("CRC32"), retired: 2, opened: 2 },
    { name: "crc-stalled", error: expect.stringContaining("CRC32"), retired: 1, opened: 1 },
    { name: "abort", error: "Error: stop Lzip", retired: 1, opened: 1 },
    { name: "budget", error: expect.stringContaining("Output byte limit"), retired: 0, opened: 0 },
    { name: "arena", error: expect.stringContaining("shared Wasm memory ceiling"), retired: 0, opened: 0 },
    { name: "empty", retired: 1, opened: 1 },
  ]);
});
