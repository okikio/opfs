---
npm/@okikio/opfs: patch
---

Decode LZ4 sequences with independent blocks in one shared Wasm arena.

Use this entrypoint in an isolated browser when concatenated LZ4 members contain independent compressed blocks. It
verifies sequence checksums in order and keeps each worker's stack and input/output spans in the same shared Wasm
memory. Supply the existing `serveSharedLz4BlockWorker` service in the worker module.

```ts
import { compileEmbeddedSharedWasm, createSharedParallelLz4SequenceDecoder } from "@okikio/opfs/native/shared";

export async function openSequence(
  source: ReadableStream<Uint8Array>,
  worker: URL,
) {
  return createSharedParallelLz4SequenceDecoder(source, {
    module: await compileEmbeddedSharedWasm(),
    maxFrames: 32,
    maxBlockBytes: 1024 * 1024,
    createWorker: () => new Worker(worker, { type: "module" }),
  });
}
```

Set `maxBlockBytes` to the largest declaration your producer uses. The decoder reserves two spans of that size per
worker before dispatch and terminates the workers when decoding finishes or is cancelled.
