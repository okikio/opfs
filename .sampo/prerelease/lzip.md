---
npm/@okikio/opfs: minor
---

Read one Lzip version 1 member and verify its decoded size and checksum before using its bytes.

```ts
import { readLzip } from "@okikio/opfs/archive/lzip";
import { createBlobSource } from "@okikio/opfs/source";

export function unpack(file: Blob, signal: AbortSignal) {
  return readLzip(createBlobSource(file), { signal, maxOutputBytes: 8 * 1024 * 1024 });
}
```

The caller keeps ownership of the source. The reader retains the decoded member within the configured output budget.
This profile accepts exactly one member with no trailing bytes.
