---
npm/@okikio/opfs: minor
---

Open a single indexed WARC gzip record without reading preceding records.

```ts
import { openWarcGzipRecord } from "@okikio/opfs/archive/warc/gzip";
import type { ByteSourceType } from "@okikio/opfs/source";

export async function preview(source: ByteSourceType, offset: number, length: number) {
  const archive = await openWarcGzipRecord(source, { offset, length });
  const record = archive.entries[0];
  if (!record?.readable) return;
  return archive.read(record.id, { length: Math.min(record.size, 4096) });
}
```

The supplied extent comes from the application's index. The reader checks the compressed member and retains one bounded
decoded record. The pattern is intended for CDXJ and other indexes with exact compressed coordinates.
