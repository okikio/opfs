import { expect, test } from "@playwright/test";
import type { LzipDeliveryType } from "./fixtures/lzip.ts";

const profiles: LzipDeliveryType[] = [{ variant: "typescript", delivery: "raw" }];
for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) profiles.push({ variant, delivery });
}

test("Lzip's portable transfer pool works without cross-origin isolation", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/index.html");
  const result = await page.evaluate(async () => {
    const { readLzipBuffered, writeLzipWorkers } = await import(
      "/src/archive/lzip/mod.ts" as string
    ) as typeof import("#src/archive/lzip/mod.ts");
    const { createByteSource } = await import("/src/source.ts" as string) as typeof import("#src/source.ts");
    const input = createByteSource(Uint8Array.of(0, 128, 255));
    const createWorker = () =>
      new Worker("/tests/browser/fixtures/lzip-write.worker.ts?variant=typescript&delivery=raw", { type: "module" });
    const [member] = await Array.fromAsync(writeLzipWorkers(input, { createWorker }));
    let message: string | undefined;
    try {
      await Array.fromAsync(writeLzipWorkers(input, { createWorker, transport: "shared" }));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    return { isolated: crossOriginIsolated, bytes: Array.from(await readLzipBuffered(member!)), message };
  });
  expect(result).toEqual({
    isolated: false,
    bytes: [0, 128, 255],
    message: "Shared Lzip input requires SharedArrayBuffer and an isolated browser context.",
  });
});

test("Lzip writer pools retire on malformed replies, missing kernels, deadline and abort", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const outcomes = await page.evaluate(async () => {
    const { writeLzipWorkers } = await import(
      "/src/archive/lzip/mod.ts" as string
    ) as typeof import("#src/archive/lzip/mod.ts");
    const { createByteSource } = await import("/src/source.ts" as string) as typeof import("#src/source.ts");
    const results = [];
    for (const mode of ["bad-member", "missing-wasm", "deadline", "abort"] as const) {
      const controller = new AbortController();
      const stalled = Promise.withResolvers<Uint8Array>();
      const reading = Promise.withResolvers<void>();
      const input = createByteSource(Uint8Array.of(0, 128, 255, 1, 2, 3));
      let retired = 0;
      const iterator = writeLzipWorkers(
        {
          ...input,
          read(offset, length, options) {
            if (mode === "abort" && offset === 3) {
              reading.resolve();
              return stalled.promise;
            }
            return input.read(offset, length, options);
          },
        },
        {
          memberBytes: 3,
          workers: mode === "abort" ? 2 : 1,
          signal: controller.signal,
          backend: mode === "missing-wasm" ? "wasm" : "portable",
          ...(mode === "deadline" ? { replyTimeoutMs: 30 } : {}),
          createWorker() {
            const worker = new Worker("/tests/browser/fixtures/lzip-write.worker.ts?variant=typescript&delivery=raw", {
              type: "module",
            });
            const events = new EventTarget();
            worker.addEventListener("message", ({ data }) => {
              if (mode === "bad-member" && data.member) data.member[data.member.length - 1] = 1;
              if (mode !== "abort") events.dispatchEvent(new MessageEvent("message", { data }));
            });
            worker.addEventListener("error", () => events.dispatchEvent(new Event("error")));
            return {
              addEventListener: events.addEventListener.bind(events),
              removeEventListener: events.removeEventListener.bind(events),
              postMessage(job: unknown, transfer: Transferable[]) {
                if (mode !== "deadline") worker.postMessage(job, transfer);
              },
              terminate() {
                retired++;
                worker.terminate();
              },
            };
          },
        },
      );
      let message: string | undefined;
      try {
        const first = iterator.next();
        if (mode === "abort") {
          await reading.promise;
          controller.abort(new Error("Stop before the stalled source replies."));
        }
        await first;
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      } finally {
        stalled.resolve(Uint8Array.of(1, 2, 3));
        await iterator.return(undefined);
      }
      results.push({ mode, retired, message });
    }
    return results;
  });
  expect(outcomes).toEqual([
    { mode: "bad-member", retired: 1, message: "Invalid Lzip writer Worker member framing." },
    { mode: "missing-wasm", retired: 1, message: "Invalid Lzip writer Worker result." },
    { mode: "deadline", retired: 1, message: "The Lzip writer Worker did not reply in time." },
    { mode: "abort", retired: 1, message: "Stop before the stalled source replies." },
  ]);
});

for (const profile of profiles) {
  test(`Lzip writer pool preserves order and owns bytes with ${profile.variant} ${profile.delivery}`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const outputs = await page.evaluate(async (profile) => {
      const { readLzipBuffered, writeLzipWorkers } = await import(
        "/src/archive/lzip/mod.ts" as string
      ) as typeof import("#src/archive/lzip/mod.ts");
      const { createByteSource } = await import("/src/source.ts" as string) as typeof import("#src/source.ts");
      const expected = new Uint8Array(
        await (await fetch("/crates/core/tests/fixtures/lzip/writer.lz")).arrayBuffer(),
        0,
        39,
      );
      const backend = profile.variant === "typescript" ? "portable" : "wasm";
      const workerUrl = `/tests/browser/fixtures/lzip-write.worker.ts?${new URLSearchParams(profile)}`;
      const results = [];
      for (const transport of ["transfer", "shared"] as const) {
        const sourceBytes = Uint8Array.of(0, 128, 255, 3, 4, 5, 6, 7, 8);
        const borrowed = new Uint8Array(3);
        const sent: Array<{ slot: number; detached: boolean; buffer: ArrayBufferLike }> = [];
        const replies: number[] = [];
        const second = Promise.withResolvers<void>();
        let opened = 0, retired = 0;
        const packets = await Array.fromAsync(writeLzipWorkers(
          {
            size: sourceBytes.length,
            stability: "caller",
            async read(offset, length) {
              borrowed.set(sourceBytes.subarray(offset, offset + length));
              return borrowed;
            },
          },
          {
            backend,
            transport,
            memberBytes: 3,
            workers: 2,
            createWorker() {
              const slot = opened++;
              const worker = new Worker(workerUrl, { type: "module" });
              const events = new EventTarget();
              worker.addEventListener("message", ({ data }) => {
                const forward = () => {
                  replies.push(slot);
                  events.dispatchEvent(new MessageEvent("message", { data }));
                };
                if (slot === 0 && data.sequence === 0) void second.promise.then(forward);
                else {
                  forward();
                  second.resolve();
                }
              });
              worker.addEventListener("error", () => events.dispatchEvent(new Event("error")));
              return {
                addEventListener: events.addEventListener.bind(events),
                removeEventListener: events.removeEventListener.bind(events),
                postMessage(job: { input: Uint8Array }, transfer: Transferable[]) {
                  const buffer = job.input.buffer;
                  worker.postMessage(job, transfer);
                  sent.push({ slot, detached: buffer.byteLength === 0, buffer });
                },
                terminate() {
                  retired++;
                  worker.terminate();
                },
              };
            },
          },
        ));
        const initial = sent[0]!, repeated = sent[2]!;
        const batch = {
          transport,
          opened,
          retired,
          replies,
          detached: sent.map((job) => job.detached),
          reused: initial.slot === repeated.slot && initial.buffer === repeated.buffer,
          sourceAttached: borrowed.byteLength === 3,
          firstExact: packets[0]?.length === expected.length &&
            packets[0].every((byte, index) => byte === expected[index]),
          plaintext: (await Promise.all(packets.map((packet) => readLzipBuffered(packet)))).map((value) =>
            Array.from(value)
          ),
        };
        let failure: string | undefined;
        try {
          await Array.fromAsync(writeLzipWorkers(createByteSource(sourceBytes.subarray(0, 3)), {
            backend,
            transport,
            maxOutputBytes: 38,
            createWorker: () => new Worker(workerUrl, { type: "module" }),
          }));
        } catch (error) {
          failure = error instanceof Error && "code" in error ? String(error.code) : undefined;
        }
        const [empty] = await Array.fromAsync(writeLzipWorkers(createByteSource(new Uint8Array()), {
          backend,
          transport,
          createWorker: () => new Worker(workerUrl, { type: "module" }),
        }));
        results.push({ ...batch, failure, empty: (await readLzipBuffered(empty!)).length });
      }
      return results;
    }, profile);
    for (const [i, transport] of ["transfer", "shared"].entries()) {
      expect(outputs[i]).toEqual({
        transport,
        opened: 2,
        retired: 2,
        replies: [1, 0, 0],
        detached: Array(3).fill(transport === "transfer"),
        reused: transport === "shared",
        sourceAttached: true,
        firstExact: true,
        plaintext: [[0, 128, 255], [3, 4, 5], [6, 7, 8]],
        failure: "budget-exceeded",
        empty: 0,
      });
    }
  });
}
