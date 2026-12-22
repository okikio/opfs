---
npm/@okikio/opfs: patch
---

Decode independent LZ4 blocks across dedicated Workers that share one Wasm linear memory. Output remains ordered, each
block is admitted before expansion, and cancellation retires the entire arena.

Use the shared block service in a dedicated Worker. The stream owns its Workers and allocates separate input and output
spans, a stack, and thread-local storage for each slot. Linked frames keep the sequential history path.

```ts
/// <reference lib="webworker" />
import { serveSharedLz4BlockWorker } from "@okikio/opfs/native/shared";

serveSharedLz4BlockWorker(globalThis);
```

The caller supplies a compiled shared module and a factory for that Worker. In an isolated browser context, the embedded
module can be compiled without fetching a separate Wasm asset.

```ts
import { compileEmbeddedSharedWasm, createSharedParallelLz4Decoder } from "@okikio/opfs/native/shared";

export async function decode(source: ReadableStream<Uint8Array>) {
  const module = await compileEmbeddedSharedWasm();
  const decoder = createSharedParallelLz4Decoder(source, {
    module,
    workers: 2,
    createWorker: () => new Worker(new URL("./shared-lz4-block.worker.ts", import.meta.url), { type: "module" }),
  });
  const bytes = await new Response(decoder.stream).arrayBuffer();
  return { bytes, result: await decoder.finished };
}
```
