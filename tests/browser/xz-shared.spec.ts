import process from "node:process";
import { expect, test } from "@playwright/test";
import type { SharedXzRequestType } from "./fixtures/xz.shared.worker.ts";

interface ExportsType {
  readonly __tls_size: { readonly value: number };
  readonly __tls_align: { readonly value: number };
  readonly opfs_alloc: (size: number) => number;
  readonly opfs_xz_simd: () => number;
}

test("XZ Workers decode disjoint ranges in one shared Wasm memory", async ({ page }) => {
  test.skip(process.env.OPFS_TEST_XZ_SHARED !== "1", "Run with the opt-in shared Wasm build.");
  await page.goto("/tests/browser/fixtures/xz.html");

  const results = await page.evaluate(async () => {
    if (!crossOriginIsolated) throw new Error("Shared Wasm requires an isolated document.");
    const root = "/.tmp/native/wasm-shared";
    const { embedded } = await import(`${root}/bytes.ts`);
    const { embedded: raw } = await import(`${root}/raw-bytes.ts`);
    const { decodeWasmText, verifyWasm, unpackWasm } = await import("/src/native/compressed.ts" as string);
    const source = new Uint8Array(await (await fetch("/crates/core/tests/fixtures/xz.xz")).arrayBuffer());
    const results = [];
    for (const variant of ["scalar", "simd"] as const) {
      for (const artifact of ["file", "raw", "gzip"]) {
        const asset = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
        const module = artifact === "file"
          ? await WebAssembly.compileStreaming(fetch(`${root}/${asset}`))
          : await WebAssembly.compile(
            artifact === "raw"
              ? await verifyWasm(raw[variant], decodeWasmText(raw[variant].raw))
              : await unpackWasm(embedded[variant]),
          );
        const memory = new WebAssembly.Memory({ initial: 256, maximum: 4096, shared: true });
        const { exports } = new WebAssembly.Instance(module, { env: { memory } });
        const host = exports as unknown as ExportsType;
        const allocate = (size: number, alignment = 1) => {
          const start = host.opfs_alloc(size + alignment - 1);
          if (start === 0) throw new RangeError("Could not allocate shared XZ fixture memory.");
          return Math.ceil(start / alignment) * alignment;
        };
        const input = allocate(source.length);
        const output = allocate(4600);
        const control = allocate(12, 4);
        new Uint8Array(memory.buffer, input, source.length).set(source);
        const flags = new Int32Array(memory.buffer, control, 3);
        flags.fill(0);
        // Allocate before dispatch. Each worker can then use the shared allocator
        // without the browser main thread doing any Wasm allocation concurrently.
        const lanes: SharedXzRequestType[] = [[4000, 4096], [4096, 8192], [8192, 8600]].map(([from, until]) => ({
          module,
          memory,
          input,
          length: source.length,
          output: output + from! - 4000,
          offset: from!,
          size: until! - from!,
          control,
          stack: allocate(1024 * 1024, 16) + 1024 * 1024,
          tls: allocate(Math.max(1, host.__tls_size.value), Math.max(1, host.__tls_align.value)),
        }));
        const workers: Worker[] = [];
        try {
          const statuses = await Promise.all(lanes.map((lane) =>
            new Promise<number>((resolve, reject) => {
              const worker = new Worker("/tests/browser/fixtures/xz.shared.worker.ts", { type: "module" });
              workers.push(worker);
              worker.onerror = (event) => reject(new Error(event.message || "Shared XZ worker failed to start."));
              worker.onmessage = ({ data }: MessageEvent<{ ready?: boolean; status?: number; error?: string }>) => {
                if (data.error) reject(new Error(data.error));
                else if (data.status !== undefined) resolve(data.status);
                else if (data.ready && Atomics.load(flags, 0) === lanes.length) {
                  Atomics.store(flags, 1, 1);
                  Atomics.notify(flags, 1);
                }
              };
              worker.postMessage(lane);
            })
          ));
          if (Atomics.load(flags, 2) !== lanes.length) throw new Error("A shared XZ lane did not publish completion.");
          const bytes = new Uint8Array(memory.buffer, output, 4600);
          const correct = bytes.every((byte, index) => {
            const at = 4000 + index;
            return byte === (at * 71 + Math.floor(at / 256)) % 256;
          });
          results.push({ statuses, correct, simd: host.opfs_xz_simd() === Number(variant === "simd") });
        } finally {
          // Discard this whole arena even if a worker trapped while holding an allocator lock.
          for (const worker of workers) worker.terminate();
        }
      }
    }
    return results;
  });
  expect(results).toHaveLength(6);
  for (const result of results) expect(result).toEqual({ statuses: [0, 0, 0], correct: true, simd: true });
});
