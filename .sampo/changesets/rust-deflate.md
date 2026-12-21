---
npm/@okikio/opfs: minor
---

Decode exact raw DEFLATE, zlib and gzip streams from the Rust core, C ABI, Node-API, or raw and embedded Wasm. The
buffered bindings validate the frame before exposing decoded bytes.

```ts
import { createRawEmbeddedWasmNative } from "@okikio/opfs/native/embedded-raw";

export async function decodeMember(gzip: Uint8Array, decodedBytes: number) {
  using native = await createRawEmbeddedWasmNative();
  return native.readDeflate(gzip, "gzip", decodedBytes);
}
```

The buffered bindings take an exact decoded length and cap compressed input at 32 MiB and decoded output at 16 MiB.
Cargo callers can also use an allocation-free raw decoder with caller-owned input, output, and history windows.
