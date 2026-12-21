---
npm/@okikio/opfs: minor
---

Read record-compressed WARC and ZipNum indexes without host decompression. WARC indexing verifies each gzip trailer,
records the exact compressed range and reuses read-ahead bytes for the following record.

```ts
import { openWarc } from "@okikio/opfs/archive/warc";
import { createBlobSource } from "@okikio/opfs/source";

export async function firstCapture(file: Blob) {
  const archive = await openWarc(createBlobSource(file));
  const entry = archive.entries.find((candidate) => candidate.readable);
  return entry ? await archive.read(entry.id) : undefined;
}
```

Each gzip member must contain one WARC record. ZipNum lookups verify the selected gzip block before parsing its lines.
