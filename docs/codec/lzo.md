# Read and write raw LZO1X blocks

Use `@okikio/opfs/codec/lzo` when another format tells you where one raw LZO1X block begins and ends. The codec reads
legacy blocks and Linux's version 1 zero-run extension. The encoder writes legacy blocks readable by liblzo2. The `lzop`
file format has a separate header, block lengths, and optional checksums.

```ts
import { decodeLzo1x, encodeLzo1x } from "@okikio/opfs/codec/lzo";
import { createByteSource } from "@okikio/opfs/source";

const plain = new TextEncoder().encode("hello hello hello");
const packed = encodeLzo1x(plain, { maxOutputBytes: 1024 });
const restored = await decodeLzo1x(createByteSource(packed), {
  decodedBytes: plain.length,
  maxOutputBytes: 1024,
});
console.log(new TextDecoder().decode(restored));
```

Use `readLzo1x` for a range source or when decoded bytes should be consumed in chunks. It borrows the source, which must
supply one stable block extent. It reads bounded windows, keeps 64 KiB of history, and yields owned chunks. `readBytes`
controls the input window and `chunkBytes` controls output granularity. Passing a signal interrupts the wait for an
outstanding source request.

Consume the iterator to completion before treating the block as structurally verified. A valid prefix may already have
been emitted when a bad terminal marker or a truncated block is detected. Use `decodeLzo1x` when the result must be
returned only after validation. The buffered result is capped at 64 MiB. Supply the enclosing format's plaintext size as
`decodedBytes` when available. Raw LZO1X has no checksum. The enclosing format owns integrity verification.

The synchronous writer borrows the input during the call. Check cancellation before calling it. The caller cannot
interrupt a synchronous encode already running on the same thread. Use a Worker when the owner must be able to stop
waiting or terminate the encoder.

## Verify against liblzo2

The tests retain raw bytes from liblzo2 2.10 and reload those files without a native dependency. To regenerate and
verify them on a system with the liblzo2 headers and library, compile the test-only oracle and run the fixture tool. The
tool also decodes OPFS's output using liblzo2. The version 1 fixture exercises the Linux-documented encoding.

```sh
mkdir -p .tmp/lzo
lzo_include=$(pkg-config --variable=includedir lzo2)
lzo_lib=$(pkg-config --variable=libdir lzo2)
cc -std=c11 -I "$lzo_include" tests/fixtures/lzo/oracle.c -L "$lzo_lib" -llzo2 -o .tmp/lzo/oracle
node tests/fixtures/lzo/prepare.ts .tmp/lzo/oracle
```

Pass `--write` as the last argument to regenerate the retained fixture bytes.

[Linux LZO format notes](https://www.kernel.org/doc/html/latest/staging/lzo.html)

## Call the Rust kernel

The `opfs_core::lzo` module reads into an exact-size destination. It validates the entire block before writing and keeps
the storage with the caller. `measure_block` returns the plaintext size without expanding any matches. The writer uses
caller-provided scratch from `scratch_words`. Reserve `maximum_encoded_len` bytes to encode in one pass, or supply a
tighter destination to preflight the encoded size. Failed calls preserve the destination and successful writes leave its
unused suffix untouched.

```rust
use opfs_core::lzo::{decode_block, encode_block, maximum_encoded_len, scratch_words};

let input = b"a reusable buffer for LZO1X";
let mut scratch = vec![0; scratch_words(input.len())];
let mut wire = vec![0; maximum_encoded_len(input.len()).unwrap()];
let written = encode_block(input, &mut wire, &mut scratch).unwrap();
let mut decoded = vec![0; input.len()];
decode_block(&wire[..written], &mut decoded).unwrap();
assert_eq!(decoded, input);
```

C consumers can call `opfs_lzo1x_read` and `opfs_lzo1x_write` from `opfs_lzo.h`. The same destination rules apply. The C
writer allocates its bounded match table for the call. Both C entrypoints limit each input and output extent to 64 MiB.
In restricted Rust hosts, provide the scratch directly through Cargo.

## Call the Wasm kernel

Use the Wasm binding when the caller already has one complete encoded block and knows the exact decoded size. The
binding copies caller bytes into private linear memory and returns a separate owned array. A Worker can call the same
binding with transferred input or a shared input view. Keep shared input stable until the call returns.

```ts
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

using native = await createEmbeddedWasmNative();
const source = new TextEncoder().encode("hello hello hello");
const packed = native.writeLzoBlock!(source, 1024);
const restored = native.readLzoBlock!(packed, source.length);
console.log(new TextDecoder().decode(restored));
```

The loader takes `"simd"` for SIMD match search. Use `createRawEmbeddedWasmNative` from
`@okikio/opfs/native/embedded-raw` on hosts without gzip decompression. To supply a Wasm file or response yourself, pass
it to `createWasmNative` from `@okikio/opfs/native/wasm`. Older Wasm binaries may omit these methods. Each extent is
capped at 64 MiB. Use the portable reader when decoding ranges or when the enclosing format omits the decoded size.
Direct raw Wasm calls must initialize every byte in both disjoint regions before calling `opfs_lzo1x_read` or
`opfs_lzo1x_write`. The TypeScript binding initializes the destination and frees both regions after each call.

Run `node --test tests/native/lzo.test.ts` and `mise run test:browser -- lzo.spec.ts` to check the exact bytes, raw ABI
failure behavior, and Worker input ownership. Imported shared Wasm memory and parallel processing across independent
blocks have separate qualification requirements.

To compare the TypeScript and C entrypoints on the same fixtures, build with `mise run build:native` and run the
following command on Node. Both paths include their output allocations and the C path includes FFI dispatch.

```sh
BENCH_NATIVE=1 BENCH_JSON=1 node --experimental-ffi bench/codec/lzo.bench.ts
```

Use `BENCH_WASM=1 BENCH_JSON=1 node bench/codec/lzo.bench.ts` to compare already-loaded scalar and SIMD Wasm. Timed
calls include linear-memory copies and output allocation. Wasm loading and compilation happen before measurement. On the
256 KiB repeated fixture with Node 26.13.1 on Apple M1 Pro, median decode/encode times were 366/111 µs for TypeScript,
29/83 µs for scalar Wasm and 30/25 µs for SIMD Wasm. This run measures warm calls on one workload.
