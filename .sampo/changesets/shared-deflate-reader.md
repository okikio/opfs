---
npm/@okikio/opfs: patch
---

Decode raw DEFLATE, zlib with preset dictionaries, and gzip streams in a dedicated Worker with shared Wasm memory. The
stream owns the Worker, verifies exact EOF, and yields owned output chunks.

Set up a dedicated Worker entrypoint in your cross-origin isolated browser application.

```ts
// inflate.worker.ts
import { serveSharedDeflateWorker } from "@okikio/opfs/native/shared";

serveSharedDeflateWorker(self);
```

```ts
import { compileEmbeddedSharedWasm, decompressSharedDeflate } from "@okikio/opfs/native/shared";

export async function unpack(source: ReadableStream<Uint8Array>, dictionary: Uint8Array) {
  const module = await compileEmbeddedSharedWasm();
  return decompressSharedDeflate(source, "deflate", {
    module,
    zlibDictionary: dictionary,
    createWorker: () => new Worker(new URL("./inflate.worker.ts", import.meta.url), { type: "module" }),
  });
}
```

Pass an `AbortSignal` or cancel the readable to stop the Worker. Read through successful EOF before treating the decoded
bytes as a verified complete stream.
