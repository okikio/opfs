---
npm/@okikio/opfs: minor
---

Add an embedded gzip and Ascii85 option for applications that want a smaller uncompressed module. The loader decodes the string, verifies the inflated bytes and returns a private instance owned by the caller.

```ts
import { createAscii85EmbeddedWasmNative } from "@okikio/opfs/native/embedded-ascii85";

using native = await createAscii85EmbeddedWasmNative();
const crc = native.crc32(new TextEncoder().encode("123456789"));
console.log(((crc ^ 0xffffffff) >>> 0).toString(16)); // cbf43926
```

The default Base64 entrypoint requires no migration. Pass `"simd"` to select the SIMD artifact. For imported shared memory, pass `"gzip-ascii85"` as the delivery argument to `compileEmbeddedSharedWasm` from `@okikio/opfs/native/shared`.

Both gzip loaders require `DecompressionStream("gzip")`. Use the raw embedded entrypoint where gzip streams are unavailable. When the host serves JavaScript with HTTP compression, compare transferred bytes before switching.
