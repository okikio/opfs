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

For direct Rust-backed XZ reads, see [the buffered range profile](xz.md).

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
console.log(inspectNative(crcOnly)); // { crc32: "wasm", crc64: "pure", sha256: "pure", lz4: "pure" }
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

## LZ4 decoding

`createLz4Decoder` takes the same `native` option. The frame, the source reads and the work ledger stay in TypeScript;
the block decoder and XXH32 run in the kernel. A decoder with any backend gives the same bytes, result, work counters
and errors, because both kernels report a bad block by the same code into one message table (`LZ4_ERRORS` in
`src/codec/lz4/block.ts`). `tests/native/lz4.ts` checks this for every backend on every fixture, on corrupt and cut
copies of them, and on frames with their checksums removed, so corrupt blocks reach the kernel.

```ts
import { createLz4Decoder } from "@okikio/opfs/codec/lz4";
import { loadNative } from "@okikio/opfs/native/load";

using loaded = await loadNative();
const { stream, finished } = createLz4Decoder(file.stream(), { native: loaded.native });
```

`bench/native/lz4.bench.ts` decodes three liblz4 frames through the whole decoder (Node.js 26.13.1, Linux x64, 2 cores;
decoded MiB/s, higher is better). The runner is noisy, so treat the numbers as ranges:

| Frame                               | TypeScript | Wasm | Node-API | C ABI |
| ----------------------------------- | ---------- | ---- | -------- | ----- |
| `independent` (130 KiB, literals)   | 323        | 557  | 521      | 552   |
| `dependent` (130 KiB, half matches) | 245        | 442  | 546      | 521   |
| `block7` (1.05 MiB, long matches)   | 270        | 350  | 288      | 376   |

The gain is about 1.1 to 2.2 times. The rest of the time is in the frame: stream reads, history copies and output
chunks, which every backend shares.

## BZip2 decoding

`createBzipDecoder` takes the same `native` option. A BZip2 block cannot go to a kernel in one call, because the
TypeScript loops read bits through an async refill and charge steps, decoded bytes and yields at fixed points inside the
block. So `crates/core/src/bzip.rs` is a resumable state machine for the four hot loops of each block:

| Phase   | Work                                | Returns early when                      |
| ------- | ----------------------------------- | --------------------------------------- |
| symbols | Huffman codes, MTF moves, RUNA/RUNB | fewer than 20 bits are left, or a yield |
| invert  | inverse BWT links                   | a yield, every 4,096 bytes              |
| verify  | the block CRC and expanded length   | a yield                                 |
| emit    | the replayed output of one chunk    | a yield, every 4,096 bytes              |

TypeScript keeps the stream and block headers, the selectors, the code lengths, the source reads, the yield callback,
the cancellation checks and the work ledger. Each phase reads the counters on entry, charges steps and decoded bytes in
the same order as the TypeScript loop, and returns `NeedInput`, `Yield`, `Done` or an error code at the points where the
TypeScript loop would await or throw. The decoder then refills, yields or throws, and calls the phase again. An error
code names one message in `BZIP_ERRORS` in `src/codec/bzip/mod.ts`, so both paths throw the same `FormatError`.

`tests/native/bzip.ts` checks the bytes, the result, the work counters, the yield count and the errors against the
TypeScript decoder for every backend, on every fixture, with small reads and a yield callback, on up to 24 one-bit flips
and 16 cut points per stream (6 and 4 for the 212 KB `multiblock` stream), and at step, decoded-byte and shared-ledger
limits. A BZip2 block CRC is checked only after the whole block is decoded, so a flipped bit always reaches the kernel;
no checksum-free copy is needed.

`bench/native/bzip.bench.ts` decodes three bzip2 streams through the whole decoder (Node.js 26.13.1, Linux x64, 2 cores;
decoded MiB/s, higher is better). The runner is noisy, so treat the numbers as ranges:

| Stream                                  | TypeScript | Wasm | Node-API | C ABI |
| --------------------------------------- | ---------- | ---- | -------- | ----- |
| `multiblock` (210,000 random bytes)     | 2.6        | 12.7 | 18.0     | 19.2  |
| `run-boundaries` (58,048 bytes of runs) | 59         | 186  | 144      | 189   |
| `long-run` (2,000,000 equal bytes)      | 77         | 278  | 295      | 349   |

The kernel charges a caller's `ledger` once each time it returns, not once per symbol. Every source read, yield and
output chunk happens at a return, after that charge, so a failing ledger throws the same error before the same
observable event. Only the ledger's own counts can differ after a failure: the failing batch is not added.

The gain is about 3 to 7 times. It is largest on random data, where the TypeScript loop spends most of its time on one
bit read and one MTF move per byte.

## LZMA decoding

`createLzmaDecoder` takes the same `native` option, and `openXz` passes its own `native` option to the LZMA2 decoder of
each block. `crates/core/src/lzma.rs` owns the dictionary, the probability model and the range coder, and runs the loop
that decodes symbols and writes their bytes into one 16 KiB output quantum. TypeScript keeps the `.lzma` header, the
LZMA2 chunk headers, the source reads, the termination checks, the cancellation checks and the work ledger.

The loop returns where the TypeScript loop would await:

| Return     | When                                                                     | The decoder then            |
| ---------- | ------------------------------------------------------------------------ | --------------------------- |
| need input | before an LZMA1 symbol with fewer than 64 bytes buffered, or a raw chunk | refills, then calls again   |
| need chunk | at the end of an LZMA2 chunk's output                                    | reads the next chunk header |
| done       | the quantum is full, 65,536 steps are used, or the stream ended          | returns the quantum         |

Each call charges steps and range decisions in the same order as the TypeScript loop, and reports the decoded and output
bytes it charged. The decoder charges them to its budget before it does anything else, so a limit fails before the same
source read or output. An error code names one message in `LZMA_ERRORS` in `src/codec/lzma/mod.ts`.

`tests/native/lzma.ts` checks the bytes, the result, the work counters, the yield count and the errors against the
TypeScript decoder for every backend, on every fixture with default reads and with 97-byte reads and a yield callback,
on up to 24 one-bit flips and 16 cut points per stream (6 and 4 for the three large streams), and at step, decision,
decoded-byte, output-byte and ledger limits. Raw LZMA has no checksum, so every flipped bit reaches the kernel.

`bench/native/lzma.bench.ts` decodes three streams through the whole decoder (Node.js 26.13.1, Linux x64, 2 cores;
decoded MiB/s, higher is better). The runner is noisy, so treat the numbers as ranges:

| Stream                                          | TypeScript | Wasm | Node-API | C ABI |
| ----------------------------------------------- | ---------- | ---- | -------- | ----- |
| `alone-wrap` (195,117 bytes, mostly literals)   | 9.3        | 23   | 33       | 35    |
| `lzma2-mixed` (2,297,152 bytes, stored chunks)  | 44         | 148  | 178      | 195   |
| `lzma2-continuation` (2,400,000 bytes, matches) | 62         | 508  | 415      | 687   |

The gain is about 2.4 to 11 times. It is smallest on the short `.lzma` stream, where the decoder returns to TypeScript
for each 64-byte lookahead refill, and largest on long matches, which the kernel copies in one loop.

## Embedded Wasm size and compatibility

The [Wasm build](../../tools/native/build.ts) compresses each binary with gzip level 9, then writes its Base64
representation into a TypeScript module. The [embedded loader](../../src/native/compressed.ts) decodes the string,
inflates it to the declared size and verifies the digest before compiling. The
[`native/embedded-raw` entrypoint](../../src/native/embedded-raw.ts) supports hosts without a gzip stream. The
[Compression Streams standard](https://compression.spec.whatwg.org/) exposes a format argument. Set compression strength
in the build tool so that hosts only have to decompress the result.

We compared the four packaged binaries at `ecdab232` on macOS ARM64 with Node 26.13.1 and
[`@std/encoding` 1.0.11](https://github.com/denoland/std/blob/main/encoding/deno.json). Start with the exact gzip level
9 bytes in each generated `bytes.ts` and replace each payload with the candidate encoder's output serialized by
`JSON.stringify`. Count the two resulting modules, including string escapes and the existing wrappers. Compress each
module separately with gzip level 6 or Brotli quality 5 as proxies for HTTP delivery. The counts exclude decoder code
and bundler transforms. Each candidate recovered all four original binaries through `DecompressionStream("gzip")` and
compiled them in Node.

| Encoding applied after gzip level 9 | Module source bytes | Gzip delivery bytes | Brotli delivery bytes |
| ----------------------------------- | ------------------: | ------------------: | --------------------: |
| Base64                              |             896,858 |             675,066 |               674,170 |
| Base64url                           |             896,851 |             675,094 |               674,322 |
| Adobe Ascii85 or btoa               |             860,675 |             695,631 |               696,518 |
| RFC 1924                            |             840,841 |             682,059 |               682,755 |
| Z85                                 |             840,841 |             682,025 |               682,746 |
| Base32                              |           1,076,094 |             683,721 |               679,772 |
| Hex                                 |           1,344,930 |             726,768 |               745,673 |

Adobe Ascii85 reduced the source by about 4% and increased gzip delivery by about 3%. Z85 and RFC 1924 reduced the
source by about 6.2% and increased gzip delivery by about 1%. Reversing the order, by Ascii85-encoding raw Wasm and
gzipping the quoted string, took 264,982–271,623 bytes per artifact. Gzip followed by Ascii85 and then gzip delivery
took 171,998–175,676 bytes per equivalent quoted payload.

On the earlier `7ec65bc1` binaries, Brotli quality 11 saved about 17% on the binary and Base64 literal. Raw DEFLATE
saved 18 binary bytes per artifact by dropping gzip framing. Node's gzip `CompressionStream` produced outputs 83–102
bytes larger than the packaged gzip level 9 payloads.

Playwright 1.66 recovered the exact Wasm digest and compiled all four gzip artifacts in Chromium 160, Firefox 162 and
WebKit 27.2. Firefox and WebKit also recovered and compiled all four Brotli artifacts. Chromium 160 rejected
`DecompressionStream("brotli")`. The comparison covers size and decoding support. Loader startup time and peak memory
still need measurement before offering another embedded delivery.

### Opt in to gzip and Ascii85

The default embedded loader uses Base64. Import the Ascii85 entrypoint when the application benefits from a smaller
uncompressed TypeScript or JavaScript module. The build compresses the binary with gzip first, encodes the resulting
bytes as Adobe Ascii85 using `@std/encoding` and serializes the string with `JSON.stringify`. The loader decodes that
string and uses the same bounded gzip inflation and digest verification as the default. The separate entrypoint loads
only the Ascii85 payload. The build pattern is also used by
[bundlejs-api's Wasm generator](https://github.com/okikio/bundlejs-api/blob/34be097/compress/scripts/build-wasm.ts).

```ts
import { createAscii85EmbeddedWasmNative } from "@okikio/opfs/native/embedded-ascii85";

using native = await createAscii85EmbeddedWasmNative();
const state = native.crc32(new TextEncoder().encode("123456789"));
console.log(((state ^ 0xffffffff) >>> 0).toString(16)); // cbf43926
```

Pass `"simd"` as the first argument to select the SIMD binary. For imported shared Wasm memory, call
`compileEmbeddedSharedWasm("scalar", "gzip-ascii85")` from `@okikio/opfs/native/shared` and pass the compiled module to
the relevant shared operation.

Run `node bench/native/embedded.ts` to compare the two encodings. Each sample runs in a fresh Node process and times the
import and the first public loader call, ending after instantiation for private Wasm and after compilation for shared
Wasm. The process peak resident set includes the runtime's starting footprint. The probe records the peak before and
after the load. Process launch, network transfer and caller operations are outside the timed region.

On Apple M1 Pro with Node 26.13.1, 15 fresh processes per entry reported the following medians. Each peak RSS value is
the median of the process high-water marks. The numbers describe local Node startup with an OS file cache.

| Wasm loader    | Base64 startup | Ascii85 startup | Base64 peak RSS | Ascii85 peak RSS |
| -------------- | -------------: | --------------: | --------------: | ---------------: |
| Private scalar |        55.0 ms |         58.8 ms |       122.9 MiB |        125.2 MiB |
| Private SIMD   |        55.4 ms |         58.9 ms |       123.9 MiB |        125.9 MiB |
| Shared scalar  |        88.5 ms |         90.3 ms |       139.0 MiB |        140.5 MiB |
| Shared SIMD    |        87.8 ms |         90.6 ms |       140.3 MiB |        140.4 MiB |

## Build the kernels

The Rust workspace is at the repository root: `crates/core` holds the kernels, and `crates/wasm`, `crates/node` and
`crates/ffi` wrap them. `rust-toolchain.toml` pins the toolchain, and Mise reads it.

| Task                        | What it does                                                               |
| --------------------------- | -------------------------------------------------------------------------- |
| `build:wasm`, `check:wasm`  | Build or check raw and embedded Wasm. Pass `--shared` for imported memory. |
| `build:native`              | Build the addon and the C library into `.tmp/native`                       |
| `check:rust`, `test:rust`   | rustfmt, Clippy with warnings denied (host and Wasm), and the Rust tests   |
| `test:miri`                 | The core, Wasm and C ABI tests under Miri, on one dated nightly            |
| `build:addon`, `test:addon` | Build this host's addon package and the loader, then install and load them |
| `test:native <runtime>`     | The equivalence tests against the built addon and library                  |
| `bench:native`              | The tables above                                                           |
