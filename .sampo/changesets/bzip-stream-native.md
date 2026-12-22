---
npm/@okikio/opfs: minor
---

Decode a complete BZip2 member in Rust through Node-API, C ABI or Wasm. Choose `streamBackend: "native"` with a backend
that exposes whole-member sessions. The decoder streams verified block bytes and reports completion after checking the
combined CRC and physical EOF.

```ts
import { createBzipDecoder } from "@okikio/opfs/codec/bzip";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";
import { createBlobSource } from "@okikio/opfs/source";

export async function decompress(packed: Blob): Promise<ArrayBuffer> {
  using native = await createEmbeddedWasmNative();
  const reader = createBzipDecoder(createBlobSource(packed), { native, streamBackend: "native" });
  const [bytes] = await Promise.all([new Response(reader.stream).arrayBuffer(), reader.finished]);
  return bytes;
}
```

Use `createSharedBzipDecoder` and `serveSharedBzipWorker` for a dedicated Worker that owns the imported-memory session.
