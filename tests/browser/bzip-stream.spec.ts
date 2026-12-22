import { expect, test } from "@playwright/test";
import type { BzipRequestType } from "./fixtures/bzip.worker.ts";
import type { BzipResultType } from "../../src/codec/bzip/mod.ts";

const longRun = "425a6831314159265359ceca4c43000f53a4008000a0000008200030cc09aa69d58a921b515243c5dc914e142433b29310c0";

test("BZip2 Workers decode the same member with transfer and ordinary shared buffers", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const results = await page.evaluate(async (longRun) => {
    const wire = Uint8Array.from(longRun.match(/../g)!, (part) => Number.parseInt(part, 16));
    const results = [];
    for (const variant of ["portable", "scalar", "simd"] as const) {
      for (const delivery of variant === "portable" ? ["raw"] as const : ["raw", "inline", "gzip"] as const) {
        for (const shared of [false, true]) {
          const input = shared ? new SharedArrayBuffer(wire.length) : wire.slice().buffer;
          const output = shared ? new SharedArrayBuffer(2_000_000) : undefined;
          if (shared) new Uint8Array(input).set(wire);
          const worker = new Worker("/tests/browser/fixtures/bzip.worker.ts", { type: "module" });
          try {
            const done = new Promise<{ receipt?: BzipResultType; bytes?: Uint8Array; error?: string }>(
              (resolve, reject) => {
                worker.onmessage = ({ data }) => resolve(data);
                worker.onerror = (event) => reject(new Error(event.message || "Could not load the BZip2 Worker."));
              },
            );
            const job: BzipRequestType = { input, variant, delivery, ...(output ? { output } : {}) };
            worker.postMessage(job, shared ? [] : [input as ArrayBuffer]);
            const reply = await done;
            if (reply.error) throw new Error(reply.error);
            const bytes = output ? new Uint8Array(output) : reply.bytes!;
            results.push({
              exact: bytes.length === 2_000_000 && bytes.every((byte) => byte === 65),
              ownership: input.byteLength === (shared ? wire.length : 0),
              integrity: reply.receipt?.integrity,
              verifiedBlocks: reply.receipt?.verifiedBlocks,
            });
          } finally {
            worker.terminate();
          }
        }
      }
    }
    return results;
  }, longRun);
  expect(results).toHaveLength(14);
  for (const result of results) {
    expect(result).toEqual({ exact: true, ownership: true, integrity: "checksum-verified", verifiedBlocks: 1 });
  }
});

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`shared BZip2 verifies an expanded member through ${variant} ${delivery} Wasm`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const result = await page.evaluate(async ({ variant, delivery, longRun }) => {
        const { createSharedBzipDecoder, compileEmbeddedSharedWasm, compileSharedWasm } = await import(
          "/src/native/shared.ts" as string
        ) as typeof import("../../src/native/shared.ts");
        const { createBlobSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
        const wire = Uint8Array.from(longRun.match(/../g)!, (part) => Number.parseInt(part, 16));
        const asset = variant === "scalar" ? "opfs.wasm" : "opfs-simd.wasm";
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/${asset}`))
          : await compileEmbeddedSharedWasm(variant, delivery);
        let retired = 0;
        const decoder = createSharedBzipDecoder(createBlobSource(new Blob([wire])), {
          module,
          inputChunkBytes: 3,
          createWorker() {
            const worker = new Worker("/tests/browser/fixtures/shared-bzip.worker.ts", { type: "module" });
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
        });
        const output = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
        const receipt = await decoder.finished;
        return { exact: output.length === 2_000_000 && output.every((byte) => byte === 65), retired, receipt };
      }, { variant, delivery, longRun });
      expect(result).toMatchObject({
        exact: true,
        retired: 1,
        receipt: {
          status: "complete",
          integrity: "checksum-verified",
          blocks: 1,
          verifiedBlocks: 1,
          work: { sourceBytes: 50, outputBytes: 2_000_000 },
        },
      });
    });
  }
}

test("shared BZip2 joins a Worker retired with a pending request", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const results = await page.evaluate(async (longRun) => {
    const { createSharedBzipDecoder, compileEmbeddedSharedWasm } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const { createBlobSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
    const packed = Uint8Array.from(longRun.match(/../g)!, (part) => Number.parseInt(part, 16));
    const module = await compileEmbeddedSharedWasm();
    const results = [];
    for (const mode of ["cancel", "abort", "timeout"]) {
      let retired = 0;
      let posted!: () => void;
      const started = new Promise<void>((resolve) => posted = resolve);
      const abort = new AbortController();
      const decoder = createSharedBzipDecoder(createBlobSource(new Blob([packed])), {
        module,
        signal: abort.signal,
        replyTimeoutMs: mode === "timeout" ? 150 : 5000,
        createWorker() {
          const worker = new Worker("/tests/browser/fixtures/shared-bzip.worker.ts?silent", { type: "module" });
          return {
            addEventListener: worker.addEventListener.bind(worker),
            removeEventListener: worker.removeEventListener.bind(worker),
            postMessage(message) {
              worker.postMessage(message);
              posted();
            },
            terminate() {
              retired++;
              worker.terminate();
            },
          };
        },
      });
      const reader = decoder.stream.getReader();
      const pending = Promise.allSettled([reader.read(), decoder.finished] as const);
      await started;
      if (mode === "cancel") await reader.cancel();
      if (mode === "abort") abort.abort(new Error("Stopped by caller."));
      const [read, finish] = await pending;
      reader.releaseLock();
      results.push({
        mode,
        retired,
        read: read.status === "fulfilled" ? read.value.done : read.reason.message,
        finish: finish.status === "fulfilled" ? finish.value.status : finish.reason.message,
      });
    }
    return results;
  }, longRun);
  expect(results).toEqual([
    { mode: "cancel", retired: 1, read: true, finish: "cancelled" },
    { mode: "abort", retired: 1, read: "Stopped by caller.", finish: "Stopped by caller." },
    {
      mode: "timeout",
      retired: 1,
      read: "The shared BZip2 Worker did not reply in time.",
      finish: "The shared BZip2 Worker did not reply in time.",
    },
  ]);
});
