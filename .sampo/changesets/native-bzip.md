---
npm/@okikio/opfs: minor
---

Decode BZip2 streams with the Wasm, Node-API or C ABI kernels. `createBzipDecoder` now takes the same `native` option as
the LZ4, XZ and ZIP readers. The Huffman and MTF symbols, the inverse BWT, the block CRC and the output replay run in
the kernel; the headers, the source reads, the yields, the cancellation checks and the work ledger stay in TypeScript.

```ts
import { createBzipDecoder } from "@okikio/opfs/codec/bzip";
import { loadNative } from "@okikio/opfs/native/load";
import { createBlobSource } from "@okikio/opfs/source";

using loaded = await loadNative();
const { stream, finished } = createBzipDecoder(createBlobSource(file), { native: loaded.native });
for await (const chunk of stream) consume(chunk);
console.log((await finished).steps); // the same count as without `native`
```

A decoder with any backend gives the same bytes, result, work counters, yields and errors as the TypeScript decoder. The
kernel stops where the TypeScript loop would await, so a yield callback runs at the same step counts, and a step or
decoded-byte limit fails at the same charge. The kernel charges a caller's `ledger` once each time it returns, not once
per symbol. The ledger throws the same error, but after a failure its counts can be lower than with the TypeScript
loops, because the failing batch is not added.

Measured through the whole decoder on Node.js 26.13.1, Linux x64, 2 cores (decoded MiB/s):

| Stream                         | TypeScript | Wasm | Node-API | C ABI |
| ------------------------------ | ---------- | ---- | -------- | ----- |
| 210,000 random bytes, 2 blocks | 2.6        | 12.7 | 18.0     | 19.2  |
| 58,048 bytes of short runs     | 59         | 186  | 144      | 189   |
| 2,000,000 equal bytes          | 77         | 278  | 295      | 349   |

`inspectNative()` now also reports the `bzip` backend, and `Native` has an optional `bzip` member. A kernel set without
it keeps the TypeScript loops. The kernel state holds the same block table as the TypeScript decoder, so the memory
policy does not change.
