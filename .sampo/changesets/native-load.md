---
npm/@okikio/opfs: minor
---

Load the fastest kernels that a host can run with one call. `loadNative()` from `@okikio/opfs/native/load` tries the
Node-API addon, then the Wasm module, then the TypeScript kernels. It never throws for a missing backend, and it records
why it skipped each faster one:

```ts
import { loadNative } from "@okikio/opfs/native/load";

using loaded = await loadNative();
console.log(loaded.backend); // "node", "wasm" or "pure"
console.log(loaded.skipped); // [{ backend: "node", kind: "unavailable", reason: "Cannot find module …" }]
```

The addon now ships on npm as `@opfs/native`. The loader package lists one prebuilt package per platform in
`optionalDependencies`, so a package manager installs only the matching binary:

| Platform             | Package                         |
| -------------------- | ------------------------------- |
| Linux x64, glibc     | `@opfs/native-linux-x64-gnu`    |
| Linux arm64, glibc   | `@opfs/native-linux-arm64-gnu`  |
| macOS, Apple silicon | `@opfs/native-darwin-arm64`     |
| macOS, Intel         | `@opfs/native-darwin-x64`       |
| Windows on Arm       | `@opfs/native-win32-arm64-msvc` |
| Linux x64, musl      | `@opfs/native-linux-x64-musl`   |
| Linux arm64, musl    | `@opfs/native-linux-arm64-musl` |
| Windows x64          | `@opfs/native-win32-x64-msvc`   |

Other platforms have no prebuilt addon; `loadNative()` uses the Wasm module there. Turn a backend off with `backends`,
for example `loadNative({ backends: ["wasm"] })`.
