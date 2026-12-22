# Read and write Snappy framed streams

Use the TypeScript reader to stream verified chunks from a stable source. This works with a borrowed Blob or a
byte-range source and does not require a native codec. Stop iteration to stop reading the source.

```ts
import { readSnappy } from "@okikio/opfs/archive/snappy";
import { createBlobSource } from "@okikio/opfs/source";

export async function inspect(file: Blob, signal: AbortSignal) {
  for await (const chunk of readSnappy(createBlobSource(file), { signal })) {
    console.log(chunk.byteLength);
  }
}
```

In Cargo, give `opfs_core::snappy::Frame` a stable borrowed slice and pass the same decoded scratch buffer on successive
calls. The frame reads one data chunk at a time. It retains only the source, cursor and remaining budgets. A returned
chunk borrows the scratch buffer until the caller finishes with it.

```rust
use opfs_core::snappy::{CHUNK_BYTES, Error, Frame, Limits};

pub fn inspect(wire: &[u8]) -> Result<usize, Error> {
    let mut frame = Frame::new(wire, Limits::default())?;
    let mut scratch = vec![0; CHUNK_BYTES];
    let mut bytes = 0;
    while let Some(chunk) = frame.next(&mut scratch)? {
        bytes += chunk.bytes.len();
    }
    Ok(bytes)
}
```

The frame validates the stream identifier, allows repeated identifiers, and skips padding and other optional chunks. A
mandatory unknown chunk fails the read. Each stored or compressed data chunk can decode to at most 64 KiB and must pass
its own masked CRC32C. A bad chunk leaves the scratch unverified and is never returned. With `Error::Capacity`, provide
a larger scratch buffer and retry. Earlier validated chunks remain valid if a later chunk fails.

The Rust limits apply to the complete supplied wire extent, total decoded bytes and number of chunk headers, including
skipped chunks. TypeScript applies byte and request budgets to its positional reads. A stream has no overall checksum or
terminal marker, so a clean end at a chunk boundary cannot establish whether any later chunks were omitted.

`opfs_core::snappy::decode_block` is the separate raw decoder for container formats that carry their own framing. It
checks the exact size and tag extents. The caller supplies any container-specific integrity check before publishing its
output. Builds with NEON, SSE2, or Wasm SIMD accelerate long matches that repeat a 1-, 2-, 4-, 8-, or 16-byte sequence.
The scalar path handles all other matches and remains available without SIMD.

The frame checksum uses hardware CRC32C when a native build enables the `native-simd` Cargo feature and targets AArch64
with CRC or x86-64 with SSE4.2. Other builds, including Wasm SIMD, use the same portable checksum over eight-byte groups
and a byte tail. CPU features are selected at build time.

## Write a Snappy frame from TypeScript

`writeSnappy` accepts the same stable range source as the reader. It emits the stream identifier and then one owned wire
packet per plaintext chunk of up to 64 KiB. It compresses a chunk when the compressed packet is smaller. Pass
`{ strategy: "stored" }` to skip match search. Both strategies write a masked CRC32C of each plaintext chunk.

```ts
import { writeSnappy } from "@okikio/opfs/archive/snappy";
import { createBlobSource } from "@okikio/opfs/source";

export async function saveSnappy(file: Blob, destination: FileSystemWritableFileStream, signal: AbortSignal) {
  for await (const packet of writeSnappy(createBlobSource(file), { signal })) {
    await destination.write(packet);
  }
}
```

The caller owns the source and destination. Close the destination after successful iteration or abort it after a
failure. Stopping iteration stops further reads and can leave a prefix in the destination. `maxSourceBytes` limits
plaintext read, `maxDecodedBytes` limits plaintext admitted for processing, and `maxOutputBytes` includes all framing
bytes written. The identifier alone represents empty input. See the
[libsnappy check](https://github.com/okikio/opfs/tree/main/tests/fixtures/snappy) to reproduce the independent writer
verification.

Supply `{ native }` to choose the Rust packet writer in Node-API, C ABI or private Wasm. Open the C ABI with
`{ snappyWrite: true }`. File-backed, raw embedded and gzip-embedded Wasm provide the same writer in scalar and SIMD
variants. The TypeScript iterator still owns source reads, order, cancellation and aggregate budgets. A backend without
the packet writer uses the portable encoder.

```ts
import { writeSnappy } from "@okikio/opfs/archive/snappy";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";
import { createBlobSource } from "@okikio/opfs/source";

export async function compress(file: Blob, signal: AbortSignal) {
  using native = await createEmbeddedWasmNative("scalar");
  const packets = await Array.fromAsync(writeSnappy(createBlobSource(file), { native, signal }));
  return new Blob(packets);
}
```

A C caller can emit the stream identifier and use
[`opfs_snappy_write_chunk`](https://github.com/okikio/opfs/blob/main/crates/ffi/include/opfs_snappy.h) with a separate
input and output region. The return value is the exact packet size. Capacity and format failures preserve the
destination.

### Write with dedicated Workers

Use `writeSnappyWorkers` when the caller wants up to four independent chunks encoded concurrently. Set `backend: "wasm"`
to use private Wasm in each Worker. The default backend uses TypeScript. `transport: "shared"` uses an ordinary
SharedArrayBuffer for input, and the default transfers an owned copy. Workers transfer their resulting packets back to
the caller in both modes.

```ts
// snappy-writer.worker.ts
import { serveSnappyWriteWorker } from "@okikio/opfs/archive/snappy";

serveSnappyWriteWorker(globalThis);
```

```ts
import { writeSnappyWorkers } from "@okikio/opfs/archive/snappy";
import { createBlobSource } from "@okikio/opfs/source";

export async function compress(file: Blob, signal: AbortSignal) {
  const packets = writeSnappyWorkers(createBlobSource(file), {
    createWorker: () => new Worker(new URL("./snappy-writer.worker.ts", import.meta.url), { type: "module" }),
    workers: 2,
    signal,
  });
  return new Blob(await Array.fromAsync(packets));
}
```

For private Wasm, pass a function such as `() => createEmbeddedWasmNative("simd")` as the handler's second argument. For
one imported shared Wasm memory, register `serveSharedSnappyWriteWorker(globalThis)` and call `writeSharedSnappy` with a
module from `compileEmbeddedSharedWasm` or `compileSharedWasm`. The shared arena leases disjoint input and output spans
and a stack per active slot. In a browser, both kinds of shared input require cross-origin isolation.

The frame owner snapshots each source range into its Worker slot, then publishes owned packets in source order. It
terminates its Workers on completion, failure, cancellation or early return. The reply deadline defaults to 30 seconds.
The caller retains the source and should publish the completed frame only after iteration succeeds.

## Write a Snappy frame from Cargo

`opfs_core::snappy::Writer` borrows a plaintext slice. The caller supplies the destination for each packet and can reuse
it after consuming the returned bytes. An `Encoder` borrows compression scratch and retains an 8 KiB match table. Pass
`None` to write stored packets without that scratch. Both strategies match the TypeScript writer's wire bytes.

```rust
use opfs_core::snappy::{Encoder, Error, WriteLimits, Writer};

pub fn write_frame(
    input: &[u8],
    scratch: &mut [u8],
    packet: &mut [u8],
    mut emit: impl FnMut(&[u8]),
) -> Result<(), Error> {
    let mut writer = Writer::new(input, WriteLimits::default())?;
    let mut fast = Encoder::new(scratch);
    while let Some(bytes) = writer.next(packet, Some(&mut fast))? {
        emit(bytes);
    }
    Ok(())
}
```

Reuse up to 64 KiB of compression scratch and a 64 KiB plus eight-byte packet destination. Short destinations or
compression scratch can return `Error::Capacity` without advancing the cursor or changing the packet destination.
`WriteLimits` counts plaintext, wire bytes, and packets including the identifier. Callers that already own stream
chunking can emit `STREAM_IDENTIFIER` and then call `write_chunk` on each nonempty plaintext chunk. Count aggregate work
in the caller when using that packet API.

The same writer runs without heap allocation in scalar Cargo and WASI Preview 1 builds. Native NEON and SSE2 builds and
Wasm SIMD builds use the existing vector prefix comparison to search for the end of a repeated sequence. The checksum
follows the target's CRC32C feature selection described above.

## Use the Rust chunk decoder from TypeScript

Pass a native backend to `readSnappy` to decode and verify each data chunk in Rust. The TypeScript reader still owns the
source, frame headers, cancellation and the aggregate work limits. The adapter returns owned bytes. If the supplied
backend lacks the chunk method, the reader uses the same portable TypeScript path.

```ts
import { readSnappy } from "@okikio/opfs/archive/snappy";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";
import { createBlobSource } from "@okikio/opfs/source";

export async function inspect(file: Blob, signal: AbortSignal) {
  using native = await createEmbeddedWasmNative("scalar");
  for await (const chunk of readSnappy(createBlobSource(file), { native, signal })) {
    console.log(chunk.byteLength);
  }
}
```

The Node-API adapter exposes the chunk decoder when the addon supplies it. Use `{ snappy: true }` when opening a C ABI
library through `createFfiNative`. The
[C header](https://github.com/okikio/opfs/blob/main/crates/ffi/include/opfs_snappy.h) defines `opfs_snappy_chunk` for
direct callers. Pass the body starting with the four-byte masked CRC32C, chunk kind 0 or 1, and one destination with the
exact decoded length. The ABI preserves the destination on failure. The same symbol is available in file-backed, raw
embedded and gzip-embedded Wasm.

A dedicated Worker can open a private module using the same API. The verified Worker tests transfer the frame or borrow
immutable shared input and return owned chunks. Choose the shared-memory reader below when Workers should import one
Wasm linear memory.

## Read with shared Wasm Workers

Serve the chunk protocol in a dedicated module Worker.

```ts
import { serveSharedSnappyWorker } from "@okikio/opfs/native/shared";

serveSharedSnappyWorker(globalThis);
```

From a cross-origin-isolated browser page, give the reader a compiled shared Wasm module and a factory that creates a
fresh Worker for each lane. Open the Wasm from a raw asset with `compileSharedWasm` or load one of the raw or gzip
embedded artifacts with `compileEmbeddedSharedWasm`.

```ts
import { compileEmbeddedSharedWasm, readSharedSnappy } from "@okikio/opfs/native/shared";
import { createBlobSource } from "@okikio/opfs/source";

export async function inspectShared(file: Blob, signal: AbortSignal) {
  const module = await compileEmbeddedSharedWasm("simd", "gzip");
  for await (
    const chunk of readSharedSnappy(createBlobSource(file), {
      module,
      signal,
      workers: 2,
      createWorker: () => new Worker(new URL("./snappy.worker.ts", import.meta.url), { type: "module" }),
    })
  ) console.log(chunk.byteLength);
}
```

Use one to four Workers. Each lane has its own stack, thread-local storage, and bounded input and output spans. The host
admits at most one chunk per lane, then waits for output in frame order. Even when a later chunk verifies first, the
reader yields the earlier chunk first. Each yielded result owns its bytes and can outlive the arena.

Early return, source failure, or abort retires the operation's Workers and discards its memory. Use the signal to stop a
pending iteration. The caller still owns the source, and any uncooperative source read may finish after retirement.
Read-ahead can charge work for a chunk that the consumer never receives. The next operation creates fresh memory. The
caller can set `replyTimeoutMs` to limit each request's wait. The default is 30 seconds.

## Decode a buffered frame on native threads

A Cargo caller with the `threads` feature can use `decode_frame_parallel` with one to four native lanes. It admits the
frame before starting any lane and gives each lane a disjoint range of the caller's output. The return value is the
decoded length. Treat the destination as provisional if any chunk fails. Rust joins every started lane before it returns
the first failure in file order.

```rust
use opfs_core::snappy::{Limits, ParallelError, decode_frame_parallel};

pub fn read(wire: &[u8], output: &mut [u8]) -> Result<usize, ParallelError> {
    let limits = Limits { output_bytes: output.len(), ..Limits::default() };
    decode_frame_parallel(wire, output, limits, 4)
}
```

Node-API and the opt-in C ABI expose `readSnappyParallel(source, options)` on threaded builds. Use
`{ snappyParallel: true }` when opening FFI. They stage the complete output and return no plaintext on error. Use
`maxOutputBytes` to bound the decoded extent and `maxChunks` to bound all frame headers, including padding and repeated
identifiers. The [C header](https://github.com/okikio/opfs/blob/main/crates/ffi/include/opfs_snappy.h) describes the
corresponding native call, which preserves the caller's destination if the frame fails.

The native benchmark uses Mitata to compare one, two, and four lanes on one fixture and 64 concatenated copies. It
includes admission, allocation, CRC32C, thread startup, and joining. Run it with `node bench/native/snappy.bench.ts`
after building the addon. Byte equivalence and failure tests run separately. The raw block tests compare repeated
matches with byte-by-byte expansion across offsets and tails. The frame tests compare CRC32C with a bitwise oracle.

## Write a complete buffered frame on native threads

Use `encode_frame_parallel` from Cargo or `native.writeSnappyParallel` from TypeScript when the whole plaintext is
available. The Node-API addon exposes the writer on threaded builds. Open FFI with `{ snappyWriteParallel: true }` for
the matching C ABI.

```ts
import { createFfiNative, type FfiHostType } from "@okikio/opfs/native/ffi";

export function compress(path: string, host: FfiHostType, plain: Uint8Array): Uint8Array {
  using native = createFfiNative(path, host, { snappyWriteParallel: true });
  const write = native.writeSnappyParallel;
  if (!write) throw new TypeError("The native library has no threaded Snappy writer.");
  return write(plain, { workers: 4, maxOutputBytes: 16 * 1024 * 1024 });
}
```

Use one to four lanes and `strategy: "stored"` to skip match search. `maxChunks` counts the identifier, and
`maxOutputBytes` includes the entire wire frame. Each lane uses a private scratch area and a disjoint part of staging
bounded by the stored-frame size. The call joins all started lanes, then publishes the exact frame in input order. A
capacity or budget failure preserves the caller's destination. Run
`BENCH_NATIVE=1 node --experimental-ffi bench/native/snappy-write.bench.ts` to compare one, two and four lanes.

[Snappy framing format](https://github.com/google/snappy/blob/1.2.2/framing_format.txt) ·
[Raw Snappy format](https://github.com/google/snappy/blob/1.2.2/format_description.txt)
