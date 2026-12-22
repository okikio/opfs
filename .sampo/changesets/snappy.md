---
npm/@okikio/opfs: minor
---

Read Snappy framed files one checked block at a time with `@okikio/opfs/archive/snappy`.

```ts
import { readSnappy } from "@okikio/opfs/archive/snappy";
import { createBlobSource } from "@okikio/opfs/source";

export async function inspect(file: Blob, signal: AbortSignal) {
  for await (const block of readSnappy(createBlobSource(file), { signal })) {
    console.log(block.byteLength);
  }
}
```

The reader checks CRC32C before returning each block and keeps decoded blocks within 64 KiB. Earlier blocks remain
usable if a later block fails. The format has no terminal checksum, so it cannot detect truncation exactly at a chunk
boundary.

Cargo consumers can use `opfs_core::snappy::Frame` to read verified chunks with reusable scratch space. The
[Snappy guide](docs/archive/snappy.md) shows the frame reader and explains the separate raw block decoder.
