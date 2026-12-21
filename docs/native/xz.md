# Read a buffered XZ range with Rust

Use this path when the application already has the encoded bytes and wants a verified decoded range. The existing
[XZ archive reader](../archive/xz.md) continues to accept a `ByteSource` for range requests against remote or large
inputs and accepts an `AbortSignal`.

```ts
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

using native = await createEmbeddedWasmNative();
const range = native.readXz(encodedBytes, 4000, 4600);
```

The embedded loader inflates a generated gzip asset and checks its size and digest before instantiating it. To control
network delivery yourself, pass the bytes or response for `@okikio/opfs/native/opfs.wasm` to `createWasmNative()`. The
SIMD alternatives are the `"simd"` embedded option and `@okikio/opfs/native/opfs-simd.wasm`. Pick the scalar artifact
when the host's SIMD support is unknown. For an inline module without decompression, use `createRawEmbeddedWasmNative()`
from `@okikio/opfs/native/embedded-raw`. Both inline entrypoints verify the exact Wasm size and digest. The compressed
entry uses `DecompressionStream` when loading.

Call `createNodeNative(addon).readXz()` with the OPFS Node-API addon or
`createFfiNative(path, host, { xz: true }).readXz()` with the C ABI library. Cargo consumers can use
`opfs_core::xz::Archive` with the `alloc` feature to parse once and read more than one range.

## Input, output and failure

The Rust profile accepts one XZ stream with one LZMA2 filter per block. Checks may be CRC32, CRC64, SHA-256 or absent.
It permits up to 32 MiB of encoded input, 16 MiB per returned range, 64 MiB of decoded data across selected blocks, an 8
MiB dictionary per active block, and 65,536 index records.

Opening verifies the framing and puts block offsets, lengths and check locations into a dense array. A read locates the
first intersecting block and uses bounded scratch space to decode each selected block through its check. The bindings
publish owned bytes only after the selected checks succeed. For an input with no stored block check, successful decoding
still validates framing and lengths. Direct Cargo callers that supply a destination to `read` or `read_parallel` must
discard it on error. Foreign callers of the C ABI must keep their input readable and immutable for the call and provide
a writable output range.

The `threads` Cargo feature adds a native path that partitions the requested range at block boundaries across up to four
scoped threads. Each thread owns a non-overlapping output slice and one decoder. Admission bounds total selected decoded
bytes before spawning. CPU work is bounded separately inside each lane. The `native-simd` feature selects NEON on ARM64
or SSE2 on x86-64 for padding checks when the target enables that instruction set. The LZMA2 symbol loop remains scalar.

## Build and verify

- `mise run build:wasm` builds the scalar and SIMD core modules with bounded private memory, then derives the compressed
  TypeScript payloads from the exact binaries. `mise run check:wasm` rebuilds and compares the raw assets and both sets
  of embedded payloads.
- `mise run test:rust` executes the workspace suite with native SIMD and threads. `mise run test:miri` checks the Rust
  ownership and pointer paths it can run.
- `mise run test:native deno` runs the C ABI and Node-API suites. The `node` and `bun` arguments select the other native
  hosts.
- `mise run test:browser -- xz.spec.ts` runs the TypeScript and Wasm ranges in Chromium, Firefox and WebKit. Each pair
  of workers compares results with bytes from an independent XZ CLI fixture. The spec exercises structured clone,
  transfer with sender detachment, a base64 string, and a SharedArrayBuffer published with an atomic completion flag.
- `node --test tests/native/xz.test.ts` checks the independent byte oracle. The standalone timing command
  `node --expose-gc bench/native/xz.bench.ts` uses Mitata arguments for scalar and SIMD Wasm and compares a single-block
  selection with a cross-block read. Each timed operation includes the open cost.

## Qualify shared Wasm linear memory

The transport test uses private linear memory for each Wasm instance. The shared-memory build exercises a separate
route. Each dedicated worker starts its own Wasm instance with the same imported memory, a distinct stack and
thread-local storage, and a disjoint range of the output. The coordinator allocates these ranges before dispatch. A
barrier admits the three workers together and the page reads output after all three calls finish.

```sh
rustup toolchain install nightly-2026-11-28 --profile minimal --component rust-src --target wasm32-unknown-unknown
mise run build:wasm -- --shared
OPFS_TEST_XZ_SHARED=1 mise run test:browser -- xz-shared.spec.ts
```

The opt-in build writes raw and embedded scalar and SIMD artifacts under `.tmp/native/wasm-shared`. It requires a
cross-origin isolated test page. The fixture discards the entire shared arena after a failure, since a terminated worker
could have held the allocator lock. The published modules use private memory. The shared build qualifies the ABI and
memory model for a future production worker pool, where request admission, cancellation and arena retirement need their
own lifecycle contract.
