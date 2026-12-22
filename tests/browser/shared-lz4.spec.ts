import { expect, test } from "@playwright/test";

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`public shared LZ4 reads through ${variant} ${delivery} Wasm`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const result = await page.evaluate(async ({ variant, delivery }) => {
        const { compileEmbeddedSharedWasm, compileSharedWasm, createSharedLz4Decoder } = await import(
          "/src/native/shared.ts" as string
        ) as typeof import("../../src/native/shared.ts");
        const { createFormatLedger } = await import(
          "/src/codec/lz4/mod.ts" as string
        ) as typeof import("../../src/codec/lz4/mod.ts");
        const { lz4Frames } = await import(
          "/tests/harness/lz4-frame.ts" as string
        ) as typeof import("../harness/lz4-frame.ts");
        const filename = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/${filename}`))
          : await compileEmbeddedSharedWasm(variant, delivery);
        const response = await fetch("/crates/core/tests/fixtures/lz4-frame.tsv");
        if (!response.ok) throw new Error("Missing LZ4 wire corpus.");
        const { wire, plain } = lz4Frames(await response.text()).find(({ profile }) => profile === "linked")!;

        let opened = 0;
        let retired = 0;
        let sharedLanes = 0;
        let owned = true;
        let unlocked = true;
        let lazy = true;
        function open(input: Uint8Array, maxDecodedBytes: number) {
          const ledger = createFormatLedger({ maxDecodedBytes });
          const grants: number[] = [];
          let end = 0;
          const source = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (end === input.length) return controller.close();
              const at = end;
              end = Math.min(end + 239, input.length);
              controller.enqueue(input.subarray(at, end));
            },
          }, { highWaterMark: 0 });
          const before = opened;
          const decoded = createSharedLz4Decoder(source, {
            module,
            ledger,
            outputChunkBytes: 1003,
            createWorker() {
              opened++;
              const worker = new Worker("/tests/browser/fixtures/shared-lz4.worker.ts", { type: "module" });
              return {
                addEventListener: worker.addEventListener.bind(worker),
                removeEventListener: worker.removeEventListener.bind(worker),
                postMessage(message: unknown) {
                  const job = message as { grant?: number; lane?: { memory: WebAssembly.Memory } };
                  if (job.lane?.memory.buffer instanceof SharedArrayBuffer) sharedLanes++;
                  if (job.grant !== undefined) {
                    grants.push(job.grant);
                    const granted = grants.reduce((sum, size) => sum + size, 0);
                    if (ledger.inspect().decodedBytes !== granted) throw new Error("Sent a grant before charging it.");
                  }
                  worker.postMessage(message);
                },
                terminate() {
                  retired++;
                  worker.terminate();
                },
              };
            },
          });
          lazy &&= !source.locked && end === 0 && opened === before;
          return { decoded, ledger, grants, source };
        }

        const complete = open(wire, plain.length);
        const reader = complete.decoded.stream.getReader();
        let offset = 0;
        let exact = true;
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
          owned &&= next.value.buffer instanceof ArrayBuffer;
          exact &&= next.value.every((byte, at) => byte === plain[offset + at]);
          offset += next.value.length;
        }
        reader.releaseLock();
        const completion = await complete.decoded.finished;
        unlocked &&= !complete.source.locked;

        const refused = open(wire, 65535);
        const corrupt = wire.slice();
        corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1;
        const damaged = open(corrupt, plain.length);
        const failures = [];
        for (const { decoded, source } of [refused, damaged]) {
          const result = await Promise.allSettled([
            (async () => {
              const reader = decoded.stream.getReader();
              try {
                while (!(await reader.read()).done) {
                  // Drain until the producer reports its original format error.
                }
              } finally {
                reader.releaseLock();
              }
            })(),
            decoded.finished,
          ]);
          failures.push(
            ...result.map((outcome) => outcome.status === "rejected" ? outcome.reason.code : "unexpected-ok"),
          );
          unlocked &&= !source.locked;
        }
        return {
          opened,
          retired,
          sharedLanes,
          owned,
          exact: exact && offset === plain.length,
          lazy,
          unlocked,
          completion,
          grants: complete.grants,
          refusedGrants: refused.grants,
          failures,
          refusedBytes: refused.ledger.inspect().decodedBytes,
          length: plain.length,
        };
      }, { variant, delivery });
      expect(result).toMatchObject({
        opened: 3,
        retired: 3,
        sharedLanes: 3,
        owned: true,
        exact: true,
        lazy: true,
        unlocked: true,
        completion: {
          status: "complete",
          integrity: "checksum-verified",
          blocks: 3,
          verifiedBlocks: 3,
          work: { decodedBytes: result.length, outputBytes: result.length },
        },
        grants: [65536, 65536, 99],
        refusedGrants: [],
        refusedBytes: 0,
        failures: ["budget-exceeded", "budget-exceeded", "checksum-mismatch", "checksum-mismatch"],
      });
    });
  }
}

test("shared LZ4 retires a Worker with a pending request", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const result = await page.evaluate(async () => {
    const { compileEmbeddedSharedWasm, createSharedLz4Decoder } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const module = await compileEmbeddedSharedWasm();
    const results = [];
    for (const mode of ["cancel", "abort", "timeout"]) {
      let retirements = 0;
      let posted!: () => void;
      const started = new Promise<void>((resolve) => posted = resolve);
      const abort = new AbortController();
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.of(4));
        },
      });
      const decoder = createSharedLz4Decoder(source, {
        module,
        signal: abort.signal,
        replyTimeoutMs: mode === "timeout" ? 150 : 5000,
        createWorker() {
          const worker = new Worker("/tests/browser/fixtures/shared-lz4.worker.ts?silent", { type: "module" });
          return {
            addEventListener: worker.addEventListener.bind(worker),
            removeEventListener: worker.removeEventListener.bind(worker),
            postMessage(message) {
              worker.postMessage(message);
              posted();
            },
            terminate() {
              retirements++;
              worker.terminate();
            },
          };
        },
      });
      const reader = decoder.stream.getReader();
      const read = Promise.allSettled([reader.read(), decoder.finished] as const);
      await started;
      if (mode === "cancel") await reader.cancel();
      if (mode === "abort") abort.abort(new Error("Stopped by caller."));
      const [first, finish] = await read;
      reader.releaseLock();
      results.push({
        mode,
        retirements,
        unlocked: !source.locked,
        read: first.status === "fulfilled" ? first.value.done : first.reason.message,
        finish: finish.status === "fulfilled" ? finish.value.status : finish.reason.message,
      });
    }
    return results;
  });
  expect(result).toEqual([
    { mode: "cancel", retirements: 1, unlocked: true, read: true, finish: "cancelled" },
    { mode: "abort", retirements: 1, unlocked: true, read: "Stopped by caller.", finish: "Stopped by caller." },
    {
      mode: "timeout",
      retirements: 1,
      unlocked: true,
      read: "The shared LZ4 Worker did not reply in time.",
      finish: "The shared LZ4 Worker did not reply in time.",
    },
  ]);
});
