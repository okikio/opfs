# Use Wasm or native hash kernels

ZIP, XZ, gzip and other readers check CRC-32, CRC-64 and SHA-256 values. By default, they use the TypeScript kernels in
`src/hash.ts`. `@okikio/opfs/native` lets a caller give them faster kernels for the same checks: a WebAssembly module
that runs on every host, a Node-API addon, or a C library through the host's FFI.

Nothing is loaded or detected when you import a native entry. You build one `Native` value and pass it as `native`.
Without it, every reader works exactly as before.

```ts
import { createBlobSource } from "@okikio/opfs/source";
import { openXz } from "@okikio/opfs/archive/xz";
import { createWasmNative } from "@okikio/opfs/native/wasm";

using native = await createWasmNative(await fetch(new URL("./opfs.wasm", import.meta.url)));
const xz = await openXz(createBlobSource(file), { native });
const { bytes, checks } = await xz.read(); // CRC-32, CRC-64 and SHA-256 checks run in the Wasm module
```

## Choose a backend

| Entry                      | Backend                 | Hosts                                        | What you pass                                |
| -------------------------- | ----------------------- | -------------------------------------------- | -------------------------------------------- |
| `@okikio/opfs/native`      | TypeScript (`pure`)     | every host                                   | nothing                                      |
| `@okikio/opfs/native/wasm` | `opfs.wasm` core module | browsers, workers, Deno, Node.js, Bun        | the module bytes, a `Response` or a `Module` |
| `@okikio/opfs/native/node` | Node-API addon          | Node.js, Bun, Deno (Node-API through `npm:`) | the loaded addon module                      |
| `@okikio/opfs/native/ffi`  | C ABI library           | Deno (`--allow-ffi`), Bun, Node.js 26.1+     | the library path and the host's FFI handle   |

`node:ffi` is experimental in Node.js 26 (Stability 1) and needs `--allow-ffi` under the permission model. Bun calls
`bun:ffi` experimental too. Treat the FFI backend as best effort; the Node-API addon is the stable native path.

`opfs.wasm` ships beside `src/native/wasm.ts` and has no imports. Both JSR and npm export it as
`@okikio/opfs/native/opfs.wasm`, so a bundler or host can resolve it by name:

```ts
import { createWasmNative } from "@okikio/opfs/native/wasm";

using native = await createWasmNative(await fetch(import.meta.resolve("@okikio/opfs/native/opfs.wasm")));
```

Deno also loads it as a module (`import source module from "@okikio/opfs/native/opfs.wasm"`), and
`createWasmNative(module)` accepts that `WebAssembly.Module`. The browser build is `wasm32-unknown-unknown` without
threads, so it needs no `SharedArrayBuffer` or cross-origin isolation.

## Load the best available kernels

`loadNative()` from `@okikio/opfs/native/load` picks a backend for you. It tries the Node-API addon, then the Wasm
module, then the TypeScript kernels, and it records why it skipped each faster one:

```ts
import { loadNative } from "@okikio/opfs/native/load";
import { openXz } from "@okikio/opfs/archive/xz";

using loaded = await loadNative();
console.log(loaded.backend, loaded.skipped); // for example "wasm" [{ backend: "node", kind: "unavailable", … }]
const xz = await openXz(source, { native: loaded.native });
```

The addon comes from npm as `@okikio/opfs-native`. That package lists one prebuilt package per platform in
`optionalDependencies`, and each one declares its `os`, `cpu` and `libc`, so npm, pnpm, Bun and Deno install only the
binary that matches:

| Package                               | Platform               |
| ------------------------------------- | ---------------------- |
| `@okikio/opfs-native-linux-x64-gnu`   | Linux x64, glibc       |
| `@okikio/opfs-native-linux-arm64-gnu` | Linux arm64, glibc     |
| `@okikio/opfs-native-darwin-arm64`    | macOS on Apple silicon |
| `@okikio/opfs-native-darwin-x64`      | macOS on Intel         |
| `@okikio/opfs-native-win32-x64-msvc`  | Windows x64            |

Other platforms, musl Linux included, have no prebuilt addon yet. `loadNative()` uses the Wasm module there. Pass
`backends: ["wasm"]` to skip the addon, or `backends: []` for the TypeScript kernels.

## Fallback and inspection

A `Native` value may supply only some kernels. A reader uses the TypeScript kernel for each one that it lacks. Leave a
kernel out to turn it off:

```ts
import { inspectNative } from "@okikio/opfs/native";
import { createWasmNative } from "@okikio/opfs/native/wasm";

using wasm = await createWasmNative(await fetch(new URL("./opfs.wasm", import.meta.url)));
const crcOnly = { backend: wasm.backend, crc32: wasm.crc32 };
console.log(inspectNative(crcOnly)); // { crc32: "wasm", crc64: "pure", sha256: "pure" }
```

Every kernel gives the same registers, checks and digests as the TypeScript kernel. A reader that uses one gives the
same bytes, checks, work counters and errors. The tests in `tests/native/` check this for every backend.

## Ownership

You own the `Native` value. `[Symbol.dispose]()` closes its open states (and the library, for FFI); later calls throw a
`TypeError`. Wasm and FFI states also close when their objects are collected. Each one also has `[Symbol.dispose]()`,
because one module holds at most 65,535 open states at once, and readers close their states when a read finishes.

## Measured speed

`mise run bench:native` measured these on Node.js 26.13.1, Linux x64 (2 cores), with `bench/native/hash.bench.ts`. Time
per call; lower is better.

| Kernel  | Input | Bitwise TS | TS     | Wasm   | Node-API | C ABI  |
| ------- | ----- | ---------- | ------ | ------ | -------- | ------ |
| CRC-32  | 4 KiB | 48.4 µs    | 5.2 µs | 2.7 µs | 2.7 µs   | 2.8 µs |
| CRC-32  | 1 MiB | 12.1 ms    | 1.3 ms | 687 µs | 679 µs   | 672 µs |
| CRC-64  | 1 MiB |            | 4.7 ms | 3.3 ms | 2.8 ms   | 2.7 ms |
| SHA-256 | 4 KiB |            | 43 µs  | 19 µs  | 6.3 µs   | 5.2 µs |
| SHA-256 | 1 MiB |            | 7.3 ms | 3.4 ms | 713 µs   | 696 µs |

The TypeScript CRC-32 now uses a slice-by-8 table that it builds on its first call. That made it about 9.5 times faster
than the bitwise kernel it replaced, with no native code. SHA-256 gains most from native code, because the native builds
use the CPU's SHA instructions.

The BZip2, LZMA, XZ and LZ4 decoders stay TypeScript. A native decoder must give the same errors and work counters as
the TypeScript decoder, which needs its own port.

## Build the kernels

The Rust workspace is at the repository root: `crates/core` holds the kernels, and `crates/wasm`, `crates/node` and
`crates/ffi` wrap them. `rust-toolchain.toml` pins the toolchain, and Mise reads it.

| Task                        | What it does                                                               |
| --------------------------- | -------------------------------------------------------------------------- |
| `build:wasm`, `check:wasm`  | Build `crates/wasm` into `src/native/opfs.wasm`, or check that it matches  |
| `build:native`              | Build the addon and the C library into `.tmp/native`                       |
| `check:rust`, `test:rust`   | rustfmt, Clippy with warnings denied (host and Wasm), and the Rust tests   |
| `test:miri`                 | The core, Wasm and C ABI tests under Miri, on one dated nightly            |
| `build:addon`, `test:addon` | Build this host's addon package and the loader, then install and load them |
| `test:native <runtime>`     | The equivalence tests against the built addon and library                  |
| `bench:native`              | The table above                                                            |
