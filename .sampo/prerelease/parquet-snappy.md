---
npm/@okikio/opfs: minor
---

Preview flat PLAIN Parquet columns whose data pages use Snappy compression.

```ts
import { openParquet } from "@okikio/opfs/dataset/parquet";
import { createBlobSource } from "@okikio/opfs/source";

export async function preview(file: Blob) {
  const table = await openParquet(createBlobSource(file));
  const column = table.columns.find((entry) => entry.readable);
  if (!column) throw new Error("This file has no supported preview column.");
  return table.read(column.id, { offset: 0, length: Math.min(table.rows, 10) });
}
```

The reader bounds stored and decoded page sizes. When present, the page CRC checks the stored bytes before decoding. V2
pages keep their definition levels separate from the compressed values. Dictionary encoding remains outside this
profile.
