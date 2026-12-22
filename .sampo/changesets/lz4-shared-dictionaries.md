---
npm/@okikio/opfs: minor
---

Read dictionary-backed LZ4 frames and sequences in shared Wasm Workers.

Use `createSharedLz4SequenceDecoder` for successive modern and skippable LZ4 members. The same dedicated
`serveSharedLz4Worker` service also supports the single-frame reader. Both readers ask the caller's `dictionary(id)`
resolver after verifying a descriptor. Cancelling during that request retires the Worker and releases the input reader.

Run the service in `lz4.worker.ts`.

```ts
/// <reference lib="webworker" />
import { serveSharedLz4Worker } from "@okikio/opfs/native/shared";

serveSharedLz4Worker(globalThis);
```

The calling side starts the decoder in an isolated page and awaits `finished` after consuming the stream.

```ts
import { compileEmbeddedSharedWasm, createSharedLz4SequenceDecoder } from "@okikio/opfs/native/shared";

export async function readSequence(input: ReadableStream<Uint8Array>, dictionaries: ReadonlyMap<number, Uint8Array>) {
  const module = await compileEmbeddedSharedWasm();
  const decoder = createSharedLz4SequenceDecoder(input, {
    module,
    createWorker: () => new Worker(new URL("./lz4.worker.ts", import.meta.url), { type: "module" }),
    dictionary: (id) => id === undefined ? undefined : dictionaries.get(id),
  });
  const bytes = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
  return { bytes, receipt: await decoder.finished };
}
```
