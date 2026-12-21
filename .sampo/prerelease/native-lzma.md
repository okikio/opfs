---
npm/@okikio/opfs: minor
---

Decode LZMA, LZMA2 and XZ streams with the Wasm, Node-API or C ABI kernels. `createLzmaDecoder` now takes the same
`native` option as the other decoders, and `openXz` passes its `native` option on to the LZMA2 decoder of each block.
The dictionary, the probability model, the range coder and the symbol loop run in the kernel; the `.lzma` header, the
LZMA2 chunk headers, the source reads, the termination checks and the work ledger stay in TypeScript.

```ts
import { createLzmaDecoder } from "@okikio/opfs/codec/lzma";
import { loadNative } from "@okikio/opfs/native/load";
import { createBlobSource } from "@okikio/opfs/source";

using loaded = await loadNative();
const { stream, finished } = createLzmaDecoder(createBlobSource(file), { format: "alone", native: loaded.native });
for await (const chunk of stream) consume(chunk);
console.log((await finished).decisions); // the same count as without `native`
```

A decoder with any backend gives the same bytes, result, work counters, yields and errors as the TypeScript decoder. The
kernel stops where the TypeScript loop would await, so the source reads happen at the same points, and a step, decision,
decoded-byte or output-byte limit fails at the same charge. The kernel charges a caller's `ledger` once each time it
returns, not once per symbol. The ledger throws the same error, but after a failure its counts can be lower than with
the TypeScript loop, because the failing batch is not added.

Measured through the whole decoder on Node.js 26.13.1, Linux x64, 2 cores (decoded MiB/s):

| Stream                                       | TypeScript | Wasm | Node-API | C ABI |
| -------------------------------------------- | ---------- | ---- | -------- | ----- |
| 195,117-byte `.lzma`, mostly literals        | 9.3        | 23   | 33       | 35    |
| 2,297,152 bytes of LZMA2 with stored chunks  | 44         | 148  | 178      | 195   |
| 2,400,000 bytes of LZMA2, almost all matches | 62         | 508  | 415      | 687   |

`inspectNative()` now also reports the `lzma` backend, and `Native` has an optional `lzma` member. A kernel set without
it keeps the TypeScript loop. The kernel state holds the same dictionary and model as the TypeScript decoder, so the
memory policy does not change.
