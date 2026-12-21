---
npm/@okikio/opfs: minor
---

Preview captures in a WACZ 1.1.1 package with a plain CDXJ index and stored gzip WARC members.

```ts
import { openWacz } from "@okikio/opfs/archive/wacz";
import type { ByteSourceType } from "@okikio/opfs/source";

export async function preview(source: ByteSourceType) {
  const collection = await openWacz(source, "indexes/index.cdxj");
  if (collection.captures.length === 0) return;
  const capture = await collection.openRecord(0);
  const record = capture.entries[0];
  if (record?.readable) return capture.read(record.id, { length: Math.min(record.size, 4096) });
}
```

The reader matches the index and WARC member to their manifest paths and sizes. It checks archive framing and the
selected gzip record. Call `verifyResource()` to check one complete resource against its manifest SHA-256. Package
authentication, writing, compressed indexes, and replay remain open.
