---
npm/@okikio/opfs: patch
---

Use private Wasm matchers in LZ4 write Workers.

The caller still uses `createParallelLz4Encoder`. Replace the Worker service initializer to select a private scalar or
SIMD Wasm instance. This example selects gzip-embedded scalar Wasm.

```ts
// lz4.worker.ts
import { serveLz4EncodeWorker } from "@okikio/opfs/codec/lz4";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

serveLz4EncodeWorker(self, () => createEmbeddedWasmNative("scalar"));
```

For raw Wasm, initialize with `createWasmNative` and give it the bytes, a response, or a compiled module. For inline
uncompressed Wasm, use `createRawEmbeddedWasmNative`. Choose `"simd"` on hosts with Wasm SIMD support. Each Worker
acquires its own match table and copies its admitted plaintext into private linear memory. Both transfer and ordinary
shared-buffer transports work with these private instances. Ordinary shared-buffer transport still uses separate Wasm
memory per Worker. The service closes the match table and Wasm instance when explicitly stopped, and an owned dedicated
Worker releases its instance when the encoder terminates it.
