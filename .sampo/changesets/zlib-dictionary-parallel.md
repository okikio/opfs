---
npm/@okikio/opfs: patch
---

Encode a single preset-dictionary zlib stream through parallel Workers or native threads. The first batch receives the
retained dictionary history and each transport produces the same wire bytes as the sequential writer.

In a browser, give the parallel codec a dedicated Worker for each lane. Put this entrypoint in a Worker module.

```ts
import { serveDeflateWorker } from "@okikio/opfs/codec/parallel";

serveDeflateWorker(self);
```

```ts
import { encodeDeflateParallel } from "@okikio/opfs/codec/parallel";

const encoder = new TextEncoder();
const dictionary = encoder.encode("common record name and value");
const source = encoder.encode("common record name and value\n".repeat(20_000));
const bytes = await encodeDeflateParallel(source, "deflate", {
  zlibDictionary: dictionary,
  workers: 2,
  createWorker: () => new Worker(new URL("./deflate.worker.ts", import.meta.url), { type: "module" }),
});
console.log(bytes.byteLength);
```

Cargo consumers can use `encode_zlib_dictionary_parallel`. The native adapters expose `writeZlibDictionaryParallel` with
a worker limit and encoded byte ceiling.
