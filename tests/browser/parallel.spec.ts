import { expect, test } from "@playwright/test";

test("one portable DEFLATE stream uses ordered Worker batches over transfer and shared input", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const result = await page.evaluate(async () => {
    const { encodeDeflateParallel } = await import(
      "/src/codec/parallel.ts" as string
    ) as typeof import("../../src/codec/parallel.ts");
    const { encodeDeflate } = await import(
      "/src/codec/encode.ts" as string
    ) as typeof import("../../src/codec/encode.ts");
    const length = 640 * 1024 + 23;
    const backing = new Uint8Array(length + 10);
    const source = backing.subarray(5, -5);
    let seed = 0x13579bdf;
    for (let index = 0; index < source.length; index++) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      source[index] = Math.floor(index / 16384) % 3 === 0 ? seed : index % 251;
    }
    const receipts = [];
    for (const format of ["deflate-raw", "deflate", "gzip"] as const) {
      const serial = new Uint8Array(
        await new Response(new Blob([source]).stream().pipeThrough(encodeDeflate(format)))
          .arrayBuffer(),
      );
      for (const memory of ["transfer", "shared"] as const) {
        let created = 0;
        let retired = 0;
        const finished: number[] = [];
        let first: Worker | undefined;
        const transferred: boolean[] = [];
        const actual = await encodeDeflateParallel(source, format, {
          memory,
          workers: 3,
          maxOutputBytes: serial.length,
          createWorker() {
            const mode = created++ === 0 ? "?mode=slow" : "";
            const worker = new Worker(`/tests/browser/fixtures/parallel.worker.ts${mode}`, { type: "module" });
            if (mode) first = worker;
            worker.addEventListener("message", ({ data }) => {
              finished.push(data.job);
              if (data.job === 1) first?.postMessage({ release: true });
            });
            return {
              addEventListener: worker.addEventListener.bind(worker),
              removeEventListener: worker.removeEventListener.bind(worker),
              postMessage(message, transfer?: Transferable[] | StructuredSerializeOptions) {
                worker.postMessage(message, Array.isArray(transfer) ? { transfer } : transfer);
                transferred.push(message.input.byteLength === 0);
              },
              terminate() {
                retired++;
                worker.terminate();
              },
            };
          },
        });
        const stream = new Blob([actual]).stream().pipeThrough(new DecompressionStream(format));
        const decoded = new Uint8Array(await new Response(stream).arrayBuffer());
        receipts.push({
          wire: actual.length === serial.length && actual.every((byte, index) => byte === serial[index]),
          decoded: decoded.length === source.length && decoded.every((byte, index) => byte === source[index]),
          detach: transferred.length === 6 && transferred.every((value) => value === (memory === "transfer")),
          untouched: backing.byteLength === length + 10,
          outOfOrder: finished.indexOf(0) > finished.indexOf(1),
          created,
          retired,
        });
      }
    }

    for (const length of [0, 16384, 2 * 8 * 16384]) {
      const plain = new Uint8Array(length).fill(0xa5);
      const serial = new Uint8Array(
        await new Response(new Blob([plain]).stream().pipeThrough(encodeDeflate("gzip"))).arrayBuffer(),
      );
      const local = await encodeDeflateParallel(plain, "gzip");
      receipts.push({
        local: local.length === serial.length && local.every((byte, index) => byte === serial[index]),
      });
    }
    return receipts;
  });

  expect(result).toHaveLength(9);
  for (const receipt of result.slice(0, 6)) {
    expect(receipt).toEqual({
      wire: true,
      decoded: true,
      detach: true,
      untouched: true,
      outOfOrder: true,
      created: 3,
      retired: 3,
    });
  }
  expect(result.slice(6)).toEqual([{ local: true }, { local: true }, { local: true }]);
});

test("Worker budget, startup, invalid reply, timeout and cancellation retire all owned endpoints", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const results = await page.evaluate(async () => {
    const { encodeDeflateParallel } = await import(
      "/src/codec/parallel.ts" as string
    ) as typeof import("../../src/codec/parallel.ts");
    const plain = new Uint8Array(512 * 1024).fill(0xa5);
    return await Promise.all(["budget", "startup", "invalid", "timeout", "abort"].map(async (scenario) => {
      const controller = new AbortController();
      let opened = 0;
      let retired = 0;
      let failed = false;
      try {
        await encodeDeflateParallel(plain, "gzip", {
          workers: 2,
          ...(scenario === "budget" ? { maxOutputBytes: 20 } : {}),
          signal: controller.signal,
          replyTimeoutMs: scenario === "timeout" ? 30 : 5000,
          createWorker() {
            if (scenario === "startup" && opened === 1) throw new Error("test startup failure");
            opened++;
            const mode = scenario === "invalid" ? "?mode=invalid" : scenario !== "budget" ? "?mode=silent" : "";
            const worker = new Worker(`/tests/browser/fixtures/parallel.worker.ts${mode}`, { type: "module" });
            return {
              addEventListener: worker.addEventListener.bind(worker),
              removeEventListener: worker.removeEventListener.bind(worker),
              postMessage(message, transfer?: Transferable[] | StructuredSerializeOptions) {
                worker.postMessage(message, Array.isArray(transfer) ? { transfer } : transfer);
                if (scenario === "abort") queueMicrotask(() => controller.abort(new Error("test stop")));
              },
              terminate() {
                retired++;
                worker.terminate();
              },
            };
          },
        });
      } catch (error) {
        const messages: Record<string, RegExp> = {
          budget: /admitted/,
          startup: /test startup failure/,
          invalid: /Invalid DEFLATE Worker reply/,
          timeout: /did not reply/,
          abort: /test stop/,
        };
        failed = messages[scenario]!.test(String(error));
      }
      return { scenario, opened, retired, failed };
    }));
  });

  expect(results).toEqual(["budget", "startup", "invalid", "timeout", "abort"].map((scenario) => ({
    scenario,
    opened: scenario === "startup" ? 1 : 2,
    retired: scenario === "startup" ? 1 : 2,
    failed: true,
  })));
});
