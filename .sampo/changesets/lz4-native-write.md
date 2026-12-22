---
npm/@okikio/opfs: patch
---

Write independent LZ4 frames through native C ABI, Node-API and private Wasm.

Select the Rust writer explicitly with `encoderBackend: "native"` and a backend that exposes `createLz4Writer`. The
stream checks its cumulative limits, verifies the native receipt, and closes the native session after completion,
cancellation or failure. The portable writer remains the default.

```ts
import { createLz4Encoder } from "@okikio/opfs/codec/lz4";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

export async function writeLz4(
  input: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
) {
  using native = await createEmbeddedWasmNative("simd");
  const writer = createLz4Encoder(input, { native, encoderBackend: "native" });
  await writer.stream.pipeTo(destination);
  return await writer.finished;
}
```

Use `{ lz4Write: true }` with the C ABI adapter. Node-API and private Wasm detect the writer when the loaded artifact
exposes it.
