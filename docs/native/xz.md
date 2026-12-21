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

## Read multiple ranges through shared Wasm

Use `readSharedXz` when a browser already has the buffered archive and needs several decoded ranges. Create one
dedicated Worker per selected range. The application owns the Worker script and URL.

```ts
// xz-worker.ts
import { serveSharedXzWorker } from "@okikio/opfs/native/shared";

serveSharedXzWorker(self);
```

```ts
import { compileEmbeddedSharedWasm, readSharedXz } from "@okikio/opfs/native/shared";

const module = await compileEmbeddedSharedWasm("scalar", "gzip");
const [first, second] = await readSharedXz(encodedBytes, [
  { offset: 4000, length: 96 },
  { offset: 8192, length: 408 },
], {
  module,
  createWorker: () => new Worker(new URL("./xz-worker.ts", import.meta.url), { type: "module" }),
  signal,
});
```

The browser document must be cross-origin isolated. `compileSharedWasm` also accepts the raw shared Wasm asset and
`compileEmbeddedSharedWasm` accepts `"inline"` for the uncompressed embedded bytes. Both deliveries are available in
scalar and SIMD builds. A private Wasm module cannot serve a shared arena. Use the portable
[XZ archive reader](../archive/xz.md) when the host or the deployment cannot provide shared memory and dedicated
Workers.

The operation accepts one to four ranges and up to 16 MiB of output in total. It snapshots the encoded input before
calling the Worker factory. Keep the input stable until that copy, especially when the caller already uses shared
memory. Each Worker has its own stack, thread-local storage and destination. It verifies the blocks intersecting its
range. Overlapping ranges can repeat block decoding. Successful results have independent buffers and follow request
order.

Abort, timeout, and decode failure reject the whole batch. The reader terminates each Worker it created and discards the
operation's shared memory. A Worker interrupted inside Wasm could hold the allocator lock, so a retry creates new
Workers and memory. The default reply timeout is 30 seconds. Set `replyTimeoutMs` to change it.

Run the maintained qualification with `OPFS_TEST_XZ_SHARED=1 mise run test:browser -- xz-shared.spec.ts`. It checks the
public reader and the underlying shared ABI in Chromium, Firefox, and WebKit. The raw and embedded shared artifacts are
checked by `mise run check:wasm -- --shared`.

With XZ Utils and Playwright Chromium installed, run `node bench/native/xz-shared.bench.ts` to measure four disjoint
ranges in one Chromium instance. It compares a private Wasm instance with one shared batch on 1 MiB and 4 MiB blocks.
The timed operations include instance setup, Worker startup and termination where used, and copying output. Wasm
compilation and fixture compression take place before sampling.
