---
npm/@okikio/opfs: patch
---

Decode independent LZ4 blocks with up to four dedicated Workers while retaining ordered output and complete frame
checksum verification.

The stream reserves each compressed block's decoded bytes before dispatch and keeps chunk output in frame order. Linked
frames use the sequential path and keep their 64 KiB history. The decoder owns its dedicated Workers and releases them
on EOF, cancellation or failure.

Put the service in `lz4-block.worker.ts`.

```ts
/// <reference lib="webworker" />
import { serveLz4BlockWorker } from "@okikio/opfs/codec/lz4";
serveLz4BlockWorker(globalThis);
```

Open the decoder on the calling side.

```ts
import { createParallelLz4Decoder } from "@okikio/opfs/codec/lz4";

export async function decodeLz4(source: ReadableStream<Uint8Array>) {
  const decoded = createParallelLz4Decoder(source, {
    workers: 2,
    createWorker: () => new Worker(new URL("./lz4-block.worker.ts", import.meta.url), { type: "module" }),
  });
  const bytes = await new Response(decoded.stream).arrayBuffer();
  return { bytes, result: await decoded.finished };
}
```
