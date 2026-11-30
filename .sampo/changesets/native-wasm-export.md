---
npm/@okikio/opfs: minor
---

Resolve the Wasm kernels by name. JSR and npm now export the module as `@okikio/opfs/native/opfs.wasm`, so a bundler or
host finds it without a path relative to `src/native/wasm.ts`.

```ts
import { createWasmNative } from "@okikio/opfs/native/wasm";

using native = await createWasmNative(await fetch(import.meta.resolve("@okikio/opfs/native/opfs.wasm")));
const state = native.crc32(new TextEncoder().encode("123456789"));
console.log(((state ^ 0xffffffff) >>> 0).toString(16)); // "cbf43926"
```

Deno also loads the module as an import. `createWasmNative` accepts the `WebAssembly.Module` that a source-phase import
gives:

```ts
import source module from "@okikio/opfs/native/opfs.wasm";
import { createWasmNative } from "@okikio/opfs/native/wasm";

using native = await createWasmNative(module);
```

The module exports only its version 1 ABI. Use it through `createWasmNative`; the raw exports are not a stable API.
