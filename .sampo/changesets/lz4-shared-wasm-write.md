---
npm/@okikio/opfs: patch
---

Write LZ4 frames with one shared Wasm memory.

In an isolated browser context, use `createSharedParallelLz4Encoder` to run Rust match search in dedicated Workers that
share one imported Wasm memory. The caller compiles the module once and allocates the arena. Each lane owns disjoint
input, output, stack, thread-local storage, a 64 KiB match table and a completion receipt. It runs one block at a time.
The caller keeps the frame cursor and copies compressed bytes into owned output before it reuses a lane.

```ts
// lz4-shared.worker.ts
import { serveSharedLz4EncodeWorker } from "@okikio/opfs/native/shared";

serveSharedLz4EncodeWorker(self);
```

```ts
// lz4-shared.ts
import { compileEmbeddedSharedWasm, createSharedParallelLz4Encoder } from "@okikio/opfs/native/shared";

export async function saveSharedLz4(
  source: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
) {
  const module = await compileEmbeddedSharedWasm("scalar", "gzip");
  const writer = createSharedParallelLz4Encoder(source, {
    module,
    createWorker: () => new Worker(new URL("./lz4-shared.worker.ts", import.meta.url), { type: "module" }),
    workers: 2,
  });
  try {
    await writer.stream.pipeTo(destination);
    return await writer.finished;
  } catch (reason) {
    await writer.stream.cancel(reason).catch(() => {});
    throw reason;
  }
}
```

Use `compileSharedWasm` with a raw shared Wasm asset, or pass `"inline"` to compile uncompressed embedded bytes. Choose
scalar or SIMD to match the host. The encoder stops the Workers and releases the arena together on completion,
cancellation, timeout, or failure. Each arena belongs to one encode. With stored mode, the encoder skips arena creation
and writes directly in the caller.
