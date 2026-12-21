---
npm/@okikio/opfs: minor
---

Add `@okikio/opfs/native`: optional Wasm, Node-API and C ABI kernels for the CRC-32, CRC-64 and SHA-256 checks that
the ZIP and XZ readers run. Pass one as `native`; without it, the readers use the TypeScript kernels as before. The
TypeScript CRC-32 itself is now about 9.5 times faster, because it uses a slice-by-8 table that it builds on its first
call.

```ts
import { createBlobSource } from "@okikio/opfs/source";
import { openXz } from "@okikio/opfs/archive/xz";
import { createWasmNative } from "@okikio/opfs/native/wasm";

using native = await createWasmNative(await fetch(new URL("./opfs.wasm", import.meta.url)));
const xz = await openXz(createBlobSource(file), { native });
const { bytes } = await xz.read();
```

The entries are `./native` (selection, `pure` and `inspectNative`), `./native/types`, `./native/wasm`
(`createWasmNative`), `./native/node` (`createNodeNative`, which takes the loaded addon) and `./native/ffi`
(`createFfiNative`, which takes the library path and the host's FFI handle). See [native kernels](docs/native/README.md).
