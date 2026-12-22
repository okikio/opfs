---
npm/@okikio/opfs: minor
---

Buffered BZip2 readers can verify blocks and replay their plaintext on bounded native threads through Node-API and C
ABI. The normal streaming API keeps its backpressure and cancellation behavior. The buffered receipt reports admitted
lanes and exact work for the verified member.

```ts
import type { Native } from "@okikio/opfs/native";

export function decode(packed: Uint8Array, capacity: number, native: Native): Uint8Array {
  if (!native.readBzipParallel) throw new Error("BZip2 native replay is unavailable.");
  return native.readBzipParallel(packed, capacity, { workers: 2 }).bytes;
}
```

Enable `bzipParallel: true` when opening a C ABI library with `createFfiNative`. The workspace budget can lower the
requested width. A single cursor owns framing, and block checksums commit in member order.
