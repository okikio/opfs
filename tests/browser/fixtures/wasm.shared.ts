/** Browser qualification for concurrent calls using one shared linear-memory arena. @module */
import { decodeWasmText, unpackWasm, verifyWasm } from "#src/native/compressed.ts";
import type { ZlibDictionaryType } from "#src/codec/zlib.ts";
import type { SharedWasmRequestType } from "./wasm.shared.worker.ts";

interface ExportsType {
  readonly __tls_size: { readonly value: number };
  readonly __tls_align: { readonly value: number };
  readonly opfs_alloc: (size: number) => number;
  readonly opfs_xz_simd: () => number;
}

interface CallType {
  readonly source: number;
  readonly flags?: number;
  readonly dictionary?: ZlibDictionaryType;
  readonly offset: number;
  readonly size: number;
}

/** Every job owns a destination, stack and TLS. Each input is immutable until the arena retires. */
export async function readShared(
  operation: SharedWasmRequestType["operation"],
  sources: Uint8Array[],
  calls: CallType[],
) {
  if (!crossOriginIsolated) throw new Error("Shared Wasm requires an isolated document.");
  const root = "/src/native/shared";
  const { embedded: gzip } = await import(`${root}/bytes.ts`);
  const { embedded: inline } = await import(`${root}/raw-bytes.ts`);
  const results = [];
  for (const variant of ["scalar", "simd"] as const) {
    for (const delivery of ["raw", "inline", "gzip"] as const) {
      const asset = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
      const module = delivery === "raw"
        ? await WebAssembly.compileStreaming(fetch(`${root}/${asset}`))
        : await WebAssembly.compile(
          delivery === "inline"
            ? await verifyWasm(inline[variant], decodeWasmText(inline[variant].raw))
            : await unpackWasm(gzip[variant]),
        );
      const memory = new WebAssembly.Memory({ initial: 256, maximum: 4096, shared: true });
      const { exports } = new WebAssembly.Instance(module, { env: { memory } });
      const host = exports as unknown as ExportsType;
      const allocate = (size: number, alignment = 1) => {
        const address = host.opfs_alloc(size + alignment - 1);
        if (address === 0) throw new RangeError("Could not allocate the shared fixture region.");
        return Math.ceil(address / alignment) * alignment;
      };

      const control = allocate(12, 4);
      const inputs = sources.map((bytes) => ({ address: allocate(bytes.length), bytes }));
      const lanes: SharedWasmRequestType[] = calls.map(({ source, flags = 0, offset, size, dictionary }) => {
        const length = dictionary?.history.length ?? 0;
        const address = dictionary ? allocate(Math.max(length, 1)) : 0;
        if (dictionary) new Uint8Array(memory.buffer, address, length).set(dictionary.history);
        return {
          operation,
          module,
          memory,
          flags,
          ...(dictionary ? { dictionary: { id: dictionary.id, address, length } } : {}),
          offset,
          size,
          control,
          input: inputs[source]!.address,
          length: inputs[source]!.bytes.length,
          output: allocate(size),
          receipt: allocate(operation === "lz4-frame" ? 32 : 8, 4),
          stack: allocate(1024 * 1024, 16) + 1024 * 1024,
          tls: allocate(Math.max(1, host.__tls_size.value), Math.max(1, host.__tls_align.value)),
        };
      });
      for (const { address, bytes } of inputs) new Uint8Array(memory.buffer, address, bytes.length).set(bytes);
      for (const { output, size } of lanes) new Uint8Array(memory.buffer, output, size).fill(0xa5);
      const barrier = new Int32Array(memory.buffer, control, 3);
      barrier.fill(0);

      const workers: Worker[] = [];
      try {
        const statuses = await Promise.all(lanes.map((lane) =>
          new Promise<number>((resolve, reject) => {
            const worker = new Worker("/tests/browser/fixtures/wasm.shared.worker.ts", { type: "module" });
            workers.push(worker);
            worker.onerror = (event) => reject(new Error(event.message || "Shared Wasm Worker failed to start."));
            worker.onmessage = ({ data }: MessageEvent<{ ready?: boolean; status?: number; error?: string }>) => {
              if (data.error) reject(new Error(data.error));
              else if (data.status !== undefined) resolve(data.status);
              else if (data.ready && Atomics.load(barrier, 0) === lanes.length) {
                Atomics.store(barrier, 1, 1);
                Atomics.notify(barrier, 1);
              }
            };
            worker.postMessage(lane);
          })
        ));
        if (Atomics.load(barrier, 2) !== lanes.length) {
          throw new Error("A shared Wasm lane did not publish completion.");
        }
        const outputs = lanes.map(({ output, size }) => new Uint8Array(memory.buffer, output, size).slice());
        results.push({
          variant,
          delivery,
          outputs,
          statuses,
          simd: host.opfs_xz_simd() === Number(variant === "simd"),
        });
      } finally {
        // Release the entire arena with its workers. A trapped worker may own the allocator lock.
        for (const worker of workers) worker.terminate();
      }
    }
  }
  return results;
}
