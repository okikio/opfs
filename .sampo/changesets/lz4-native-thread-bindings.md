---
npm/@okikio/opfs: patch
---

Write complete LZ4 frames on native threads through C ABI and Node-API.

The thread-enabled Node addon exposes `native.writeLz4FrameParallel`. Select the C ABI version with
`createFfiNative(library, host, { lz4WriteParallel: true })`. The managed APIs accept a complete byte view and require
an explicit output capacity of at most 64 MiB. They return an owned frame and its complete input, output and block
counts. Both calls are synchronous and join their native threads before returning.

```ts
import type { Native } from "@okikio/opfs/native/types";

export function writeLz4(native: Native, input: Uint8Array, capacity: number) {
  const write = native.writeLz4FrameParallel;
  if (!write) throw new Error("This native build has no threaded LZ4 writer.");
  return write(input, capacity, { contentSize: input.length, workers: 4 });
}
```

Direct C callers use
`opfs_lz4_frame_write_parallel(input, length, output, capacity, blockBytes, blocks, flags, size,
workers, receipt)`.
Lengths, flags, and worker count use `uint32_t`. Bits 0 through 3 select fast matching, block checksum, content
checksum, and declared size. With bit 3 clear, pass zero for `size`. Keep the initialized input and output spans and the
24-byte receipt live and disjoint until return. The function returns 2 on success and writes six little-endian
`uint32_t` values in order.

| Index | Value                                                        |
| ----: | ------------------------------------------------------------ |
|   0–1 | Plaintext bytes read and frame bytes written                 |
|   2–3 | Cumulative plaintext bytes admitted and frame bytes admitted |
|   4–5 | Compressed blocks and stored blocks                          |

A negative status leaves the receipt untouched. Treat the output as scratch because the writer can reject a later packet
after writing an earlier one. Node-API and managed C ABI callers receive only successful output.
