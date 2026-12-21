---
npm/@okikio/opfs: minor
---

Decode LZ4 frames with the Wasm, Node-API or C ABI kernels. `createLz4Decoder` now takes the same `native` option as the
XZ and ZIP readers. The block decoder and XXH32 run in the kernel; the frame, the source reads and the work ledger stay
in TypeScript.

```ts
import { createLz4Decoder } from "@okikio/opfs/codec/lz4";
import { loadNative } from "@okikio/opfs/native/load";

using loaded = await loadNative();
const { stream, finished } = createLz4Decoder(file.stream(), { native: loaded.native });
for await (const chunk of stream) consume(chunk);
console.log((await finished).work); // the same counters as without `native`
```

A decoder with any backend gives the same bytes, result, work counters and errors as the TypeScript decoder. Both
kernels report a bad block by a code into one message table, so a corrupt block throws the same `FormatError` with the
same message.

Measured through the whole decoder on Node.js 26.13.1, Linux x64, 2 cores (decoded MiB/s):

| Frame                                | TypeScript | Wasm | Node-API | C ABI |
| ------------------------------------ | ---------- | ---- | -------- | ----- |
| 130 KiB, mostly literals             | 323        | 557  | 521      | 552   |
| 130 KiB, linked blocks, half matches | 245        | 442  | 546      | 521   |
| 1.05 MiB, long matches               | 270        | 350  | 288      | 376   |

`inspectNative()` now also reports the `lz4` backend. `Native` has an optional `lz4` member, so a custom kernel set can
supply only the LZ4 kernels.
