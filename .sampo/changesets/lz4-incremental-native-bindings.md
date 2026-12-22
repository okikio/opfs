---
npm/@okikio/opfs: patch
---

Write incremental LZ4 frames through threaded native bindings.

Set `encoderBackend: "native"` and pass `nativeWorkers` from one to four to `createLz4Encoder`. A thread-enabled
Node-API addon provides this capability automatically. Enable it for C ABI with
`createFfiNative(library, host, { lz4WriteThreaded: true })`.

```ts
import { createLz4Encoder } from "@okikio/opfs/codec/lz4";
import type { Native } from "@okikio/opfs/native/types";

export async function saveLz4(
  native: Native,
  source: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
) {
  const writer = createLz4Encoder(source, { native, encoderBackend: "native", nativeWorkers: 4 });
  try {
    await writer.stream.pipeTo(destination);
    return await writer.finished;
  } catch (reason) {
    await writer.stream.cancel(reason).catch(() => {});
    throw reason;
  }
}
```

Each native step is synchronous, bounds the input and output spans to 64 KiB, and joins its threads before returning. An
incomplete batch can request more input before emitting a block. Closing the stream releases the native writer and its
batch. Omitting `nativeWorkers` selects the existing sequential native writer when the native backend is selected.

Direct C callers use `opfs_lz4_write_threaded_open(inputLimit, outputLimit, blockBytes, blocks, flags, size, workers)`.
All arguments are `uint32_t`, and the function returns `0` if it cannot open the writer. Use `opfs_lz4_write_step` with
its existing flags, bounds and 24-byte receipt. The step returns `0` for input, `1` for output, or `2` for completion.
On a negative status it leaves caller output and receipt untouched. Use `opfs_close` to invalidate the handle. A step
already holding the state may finish after a concurrent close. Its caller must keep its buffers live until that step
returns.
