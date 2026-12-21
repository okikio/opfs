---
npm/@okikio/opfs: minor
---

Read ZIP method-8 entries on hosts without native raw DEFLATE. The portable decoder preserves exact prefix limits,
full-read CRC checks, and the existing encryption authentication workflow. Full reads use the portable decoder to check
the exact DEFLATE ending, including on hosts whose native decoder accepts a truncated final block.

```ts
import { openZip } from "@okikio/opfs/archive/zip";
import { createBlobSource } from "@okikio/opfs/source";

export async function preview(file: Blob, entryId: number) {
  const archive = await openZip(createBlobSource(file));
  return await archive.read(entryId, { offset: 0, length: 16 });
}
```

A partial unencrypted read can stop with the CRC pending. Use `verify: true` to finish the complete member and check its
CRC before returning the same selection. WinZip AES still authenticates the ciphertext before any inflation.
