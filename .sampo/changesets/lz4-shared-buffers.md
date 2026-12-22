---
npm/@okikio/opfs: patch
---

Parallel LZ4 readers can reuse ordinary SharedArrayBuffer slots with TypeScript or private Wasm Workers. Transferable
buffers remain the default.

Use the existing `serveLz4BlockWorker` service in a dedicated Worker. In the browser, ordinary shared buffers require an
isolated context. The reader releases each slot only after copying its decoded bytes into owned output.

```ts
import { createParallelLz4Decoder } from "@okikio/opfs/codec/lz4";

export async function decode(source: ReadableStream<Uint8Array>) {
  const decoder = createParallelLz4Decoder(source, {
    transport: "shared",
    workers: 2,
    createWorker: () => new Worker(new URL("./lz4-block.worker.ts", import.meta.url), { type: "module" }),
  });
  const bytes = await new Response(decoder.stream).arrayBuffer();
  return { bytes, result: await decoder.finished };
}
```

The Worker module registers the service on its dedicated scope.

```ts
/// <reference lib="webworker" />
import { serveLz4BlockWorker } from "@okikio/opfs/codec/lz4";

serveLz4BlockWorker(globalThis);
```
