---
npm/@okikio/opfs: patch
---

Read small XAR archives on runtimes without DecompressionStream. The portable zlib path verifies the exact output and
Adler-32 before returning bytes.

```ts
import { openXar } from "@okikio/opfs/archive/xar";
import { createBlobSource } from "@okikio/opfs/source";

export async function entries(archive: Blob, subtle: SubtleCrypto) {
  const xar = await openXar(createBlobSource(archive), { subtle });
  return xar.entries;
}
```

The fallback admits zlib members with a 32 KiB window and no preset dictionary. The raw compressed payload and decoded
output each have a 64 KiB limit. Hosts that provide `DecompressionStream` continue to use the native decoder.
