---
npm/@okikio/opfs: minor
---

Stream raw DEFLATE, zlib and gzip through the Rust C ABI, Node-API and Wasm backends. Use an explicit native backend in
the compression or ZIP reader to decode without buffering the entire member.

```ts
import { decompressStream } from "@okikio/opfs/codec/native";
import { createRawEmbeddedWasmNative } from "@okikio/opfs/native/embedded-raw";

export async function unpack(input: ReadableStream<Uint8Array>, output: WritableStream<Uint8Array>) {
  using native = await createRawEmbeddedWasmNative();
  await decompressStream(input, "gzip", { native, maxDecodedBytes: 16 * 1024 * 1024 }).pipeTo(output);
}
```

The stream releases the backend state when the read finishes, fails, or is cancelled. A successful EOF verifies the
exact DEFLATE ending and the gzip or zlib trailer. Previously delivered chunks remain provisional until then.
