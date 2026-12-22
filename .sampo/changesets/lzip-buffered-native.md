---
npm/@okikio/opfs: patch
---

Read a complete in-memory Lzip member with `readLzipBuffered` from `@okikio/opfs/archive/lzip`. It verifies the end
marker, exact size and CRC before returning owned bytes. The default uses TypeScript. Passing a compatible Node-API
backend, a C ABI backend opened with `{ lzip: true }`, or a private-memory Wasm backend runs the Rust decoder. Scalar
and SIMD-enabled Wasm builds both support raw, inline and gzip delivery.

```ts
import { readLzipBuffered } from "@okikio/opfs/archive/lzip";
import type { Native } from "@okikio/opfs/native/types";

export function decodeMember(bytes: Uint8Array, native: Native) {
  return readLzipBuffered(bytes, { native, maxOutputBytes: 8 * 1024 * 1024 });
}
```

Use `readLzip` or `openLzip` for remote or range-backed input. The buffered entry point caps input and output at 64 MiB
each and defaults to a 16 MiB output budget. The native call is synchronous within the buffered operation. C callers can
use `opfs_lzip_member` with an exact-size destination. A checksum or decode failure leaves that destination untouched.

Use `readSharedLzipBatch` from `@okikio/opfs/native/shared` to read selected members concurrently from a stable byte
source. Pass their zero-based indices, a compiled shared-memory Wasm module, and a factory for dedicated Workers that
run `serveSharedLzipWorker(globalThis)`. A browser needs a cross-origin-isolated page for this backend. The result keeps
selection order and owns its bytes. The batch retires its Workers before returning or rejecting. The input and output
budgets cover the complete selection, including repeated indices.
