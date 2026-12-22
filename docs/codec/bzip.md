# Decode BZip2 with bounded block state

`createBzipDecoder()` decodes one BZip2 stream from a caller-owned exact-range byte source. It exposes a readable stream
and a separate terminal result. This example deliberately collects at most 16 MiB of returned bytes; callers that do not
need a complete buffer can consume chunks instead.

```ts
import { createBlobSource } from "@okikio/opfs/source";
import { createBzipDecoder } from "@okikio/opfs/codec/bzip";

export async function decodeBzip(packed: ArrayBuffer): Promise<ArrayBuffer> {
  const decoder = createBzipDecoder(createBlobSource(new Blob([packed])), {
    maxSourceBytes: 64 * 1024 * 1024,
    maxDecodedBytes: 64 * 1024 * 1024,
    maxOutputBytes: 16 * 1024 * 1024,
    maxMemoryBytes: 8 * 1024 * 1024,
    outputChunkBytes: 65536,
  });
  const [bytes, result] = await Promise.all([
    new Response(decoder.stream).arrayBuffer(),
    decoder.finished,
  ]);
  console.log(result.integrity, result.blocks, result.steps, result.work);
  return bytes;
}
```

Both promises are observed. A block checksum can pass while the later combined checksum or terminal extent fails. Treat
the operation as complete only when `finished` resolves with `status: "complete"` and `integrity: "checksum-verified"`.
These CRCs detect corruption; they do not authenticate a publisher, filename or archive.

## Read a member in Cargo

With the `alloc` feature, `opfs_core::bzip::stream::Decoder` reads the same single-member profile through caller-owned
input and output spans. It retains a bounded bit window, selectors, Huffman tables and one transformed block.

- Advance the source by `Step::read`. Keep the unconsumed suffix and its final flag when a call pauses.
- On `Need::Block { bytes }`, the block CRC has passed. The receipt gives the expanded size before any plaintext from
  that block is written. A caller can stop at this point if a shared output policy would refuse the whole block.
- On `Need::Output`, consume `Step::written` bytes and supply another output span. Provide fresh input only when
  `Need::Input` reports that the offered span was consumed. `Need::Yield` is a work checkpoint.
- Treat `Need::Done` as the completion receipt. It requires a matching combined CRC, zero terminal padding and physical
  EOF. A later footer error can follow bytes from earlier verified blocks.

Source, decoded-work, output, transformed block size, memory, block count and CPU-step limits are cumulative where
applicable. The Rust memory limit covers logical decoder workspace. The caller manages I/O and output lifetime. The
Cargo tests also run under WASI Preview 1.

## Use a whole-member native session from JavaScript

`streamBackend: "native"` moves the complete BZip2 cursor into Rust. The host still acquires exact source ranges,
charges the shared ledger at bounded step boundaries, and admits each output chunk before replay.

```ts
import { createBzipDecoder } from "@okikio/opfs/codec/bzip";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";
import { createBlobSource } from "@okikio/opfs/source";

export async function decodeInWasm(packed: Blob): Promise<ArrayBuffer> {
  using native = await createEmbeddedWasmNative();
  const decoder = createBzipDecoder(createBlobSource(packed), { native, streamBackend: "native" });
  const [bytes] = await Promise.all([new Response(decoder.stream).arrayBuffer(), decoder.finished]);
  return bytes;
}
```

Node-API detects the whole-member factory when present. Use `bzipStream: true` with `createFfiNative` to load the
additional C ABI entry points. `createSharedBzipDecoder` from `@okikio/opfs/native/shared` takes an imported-memory
module and a dedicated Worker factory. Install `serveSharedBzipWorker` in the Worker. Cancellation retires that Worker
and `finished` waits for its retirement. Browser shared-memory use requires cross-origin isolation.

Direct C ABI callers open with `opfs_bzip_stream_open(limits)`, advance with
`opfs_bzip_stream_step(handle, input, inputBytes, output, capacity, final, receipt)`, and release the handle with
`opfs_close`. The limit record is eight little-endian unsigned 64-bit words in order of source bytes, decoded work,
output bytes, block bytes, blocks, workspace bytes, steps and output span bytes. Input and output spans are at most 64
KiB. The disjoint writable receipt is 72 bytes. Its nine unsigned 64-bit words record bytes read and written, cumulative
decoded work and steps, admitted workspace, advertised block bytes, admitted and verified block counts, and the verified
block's expanded size when the status is 4. Statuses 0, 1, 2 and 3 signal input, output, completion and a work
checkpoint. A negative status leaves the receipt and output spans untouched.

## A verified prefix still decodes its complete block

The stream releases bytes only after their complete block CRC passes. It does not buffer all expanded block output.
Instead it retains bounded transformed block state, traverses that state to check the CRC, then traverses it again to
emit chunks. A three-byte preview can therefore require much more input and CPU work than three bytes. There is no
random-access or constant-memory byte-streaming claim.

The header's `1` through `9` selects a transformed block capacity of 100,000 through 900,000 bytes. That is not a
plaintext limit: the independent corpus contains a genuine `BZh1` stream with 50 compressed bytes and two million
expanded `A` bytes. The inverse run-length transform can expand one block far beyond its header capacity.

To stop after a prefix, set `outputChunkBytes` to a suitable quantum, read a chunk and cancel the reader. Every returned
byte came from a block whose CRC passed, but `finished` reports `status: "cancelled"` and whole-stream
`integrity: "checksum-pending"`. `verifiedBlocks` names how many complete block checks passed, including a block whose
output was only partly consumed. It does not verify an unseen footer or later blocks. An empty stream can complete with
zero blocks and a matching zero combined CRC.

## Move block verification to dedicated Workers

Pass `verificationWorker` to `createBzipDecoder` to run inverse BWT and CRC verification off the caller's thread. The
caller still reads the source, parses Huffman symbols and replays the verified block as bounded chunks. The factory must
supply a fresh, trusted dedicated Worker. In that Worker, call `serveBzipBlockWorker` from `@okikio/opfs/codec/bzip`
with the Worker scope.

```ts
const decoder = createBzipDecoder(source, {
  verificationWorker: {
    createWorker: () => new Worker(new URL("./bzip-block.worker.js", import.meta.url), { type: "module" }),
    transport: "transfer",
    workers: 2,
  },
});
```

Transfer moves the transformed table into a Worker and back without copying it. Set `transport: "shared"` to reuse an
ordinary `SharedArrayBuffer` per slot in an isolated browser context. Request one to four Workers. The default is one.
The pool reads ahead only when the remaining work budget can cover the queued blocks and another parse. Tight budgets
keep one block in flight, and the workspace budget can reduce the number of slots. Replies may arrive out of order. The
decoder commits checksums and replays blocks in wire order before reporting a later refusal.

Workers never receive the caller's source or expanded output chunks. The decoder retires all Workers on completion,
rejection, or cancellation. Observe `decoder.finished` to wait for retirement. The deadline for each reply defaults to
30 seconds.

Use portable framing and local work limits with this option. A native backend, external work ledger, or caller `yield`
callback requires using the reader without `verificationWorker`. That preserves the caller's accounting and scheduling
semantics.

To use private Wasm for inverse BWT and CRC, add `backend: "wasm"` to `verificationWorker` and initialize the Worker
with a Wasm backend. The Worker accepts raw, inline, or gzip-embedded scalar and SIMD artifacts.

```ts
import { serveBzipBlockWorker } from "@okikio/opfs/codec/bzip";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

serveBzipBlockWorker(globalThis, () => createEmbeddedWasmNative("scalar"));
```

The Worker copies the occupied table prefix into private Wasm memory and returns the linked table for replay. A shared
transport uses an ordinary `SharedArrayBuffer` between agents. Private Wasm scratch for the table, frequency counts and
receipt is included in the per-slot memory budget.

For direct verification in imported shared Wasm memory, set `backend: "shared-wasm"` and pass the module from
`compileSharedWasm` or `compileEmbeddedSharedWasm`. Use `serveSharedBzipBlockWorker` from `@okikio/opfs/native/shared`
in the endpoint instead of the private-memory launcher.

```ts
const module = await compileEmbeddedSharedWasm("scalar", "gzip");
const decoder = createBzipDecoder(source, {
  verificationWorker: {
    backend: "shared-wasm",
    module,
    workers: 3,
    createWorker: () => new Worker(new URL("./shared-bzip-block.worker.js", import.meta.url), { type: "module" }),
  },
});
```

All slots use one imported linear memory. The parser writes the table there, a Worker links and verifies it in place,
and the caller replays from the same table. A slot's table, counters, receipt, stack and thread-local storage count
toward the workspace budget. The module's initial 16 MiB of linear memory is separate from that logical workspace. If a
request is interrupted, the decoder retires the Workers and discards the arena before resolving `finished`.

## Verify and replay a buffered member on native threads

Use `native.readBzipParallel(packed, capacity, { workers })` with a native addon that exposes it. Enable
`bzipParallel: true` when opening the C ABI library through `createFfiNative`. The receipt includes the plaintext,
cumulative work, verified block count and `lanes`, the width admitted by the workspace budget.

One lane parses headers and Huffman symbols. Native threads can run inverse BWT and CRC verification while the cursor
parses later blocks. The decoder commits checksums in wire order and reserves each disjoint output range before replay.
Each lane holds one transformed block, and the pool joins before the call returns. Request one to four lanes including
the caller thread. The workspace budget can reduce that width. Tight work limits keep verification on the caller thread
and still permit threaded replay when the workspace allows it. The first invalid block takes precedence over a failure
encountered later by the cursor.

Cargo callers with the `threads` feature can use `opfs_core::bzip::stream::decode_parallel`. If it fails, treat the
destination as scratch. The raw C ABI `opfs_bzip_read_parallel` uses the same limits and receipt records as the
streaming ABI. Set the output span limit word to zero and pass an initialized destination and the Worker limit
separately. On success, receipt word 8 reports admitted lanes. The JavaScript adapter returns owned plaintext only after
successful completion.

Rust builds with `native-simd` use NEON on AArch64 or SSE2 on x86-64 for move-to-front ranks 1 through 15. The SIMD Wasm
builds use the same short-rank operation with `simd128`. Longer moves use the scalar path. Both paths charge the same
work before changing the table. This helps workloads such as text, where recently used bytes often have short ranks.

## Write a bounded BZip2 member

`createBzipEncoder` borrows a stable `ByteSource` and returns a stream of BZh1 bytes plus a `finished` receipt. It reads
at most 64 KiB of source per block. This leaves room below the BZh1 transformed limit when four identical bytes grow to
five during the first run-length transform. The writer sorts cyclic rotations with bounded typed arrays, emits canonical
fixed-width Huffman tables, and carries unfinished bits across block boundaries. It writes the block CRCs, combined
member CRC, and zero padding. Empty input produces a complete empty member.

```ts
import { createBzipEncoder } from "@okikio/opfs/codec/bzip";

const encoded = createBzipEncoder(source, { outputChunkBytes: 4096 });
await encoded.stream.pipeTo(destination);
const receipt = await encoded.finished;
```

The writer's limits apply before acquisition, scratch allocation, or returning bytes. Fixed-width tables can expand
incompressible data. With an output limit, a caller must observe `finished` before treating already returned bytes as a
complete member. Cancel the stream or use an abort signal to stop. Cancellation joins an in-flight source read without
closing the borrowed source. The writer runs in restricted TypeScript.

Rust consumers can use `opfs_core::bzip::write::Writer` with the `alloc` feature. `step` borrows plaintext and encoded
output spans for one call. Re-offer the unconsumed suffix with the same final flag after backpressure or a packet
checkpoint. `EncodeNeed::Done` confirms the footer and padding drained. `EncodeLimits` bounds plaintext, decoded work,
output, block count, scratch, and steps. Drop the writer to release its workspace after completion or early stop.

Cargo and WASI produce the same bytes and work totals as the portable writer. Independent bzip2 and 7-Zip consumers can
check freshly emitted Rust packets with `node tests/fixtures/bzip/check-writer.ts --rust`.

For a complete plaintext span, Cargo consumers can enable `opfs-core/threads` and call
`opfs_core::bzip::write::encode_parallel`. It accepts a caller-owned output slice and a width of one through four lanes.
Each batch borrows disjoint plaintext blocks and joins every started Worker before the caller frames the member in
source order. The memory grant accounts for work arrays and requested native stack extents. Tight work or memory grants
reduce concurrency, and one lane uses the caller thread. Treat the destination as scratch on error. On success the
receipt gives the initialized prefix, exact work and actual concurrency.

To verify the buffered Cargo writer with bzip2 and 7-Zip, run
`node tests/fixtures/bzip/check-writer.ts --rust-parallel`.

Use `opfs_core::bzip::write::ParallelWriter` when plaintext arrives in fragments. Its `step` accepts an input span and a
caller-owned output span. It can hold partial input until a batch is ready, then drain the encoded bytes over multiple
calls. After a partial write, present the unconsumed input suffix again. Once a span is marked final, keep that flag set
while draining the member. The caller can inspect progress, workspace and peak lanes. Native threads borrow only the
cursor's batch and always join before a step returns. A terminal refusal releases the batch while preserving the last
successful receipt.

To verify the incremental native-threaded path against bzip2 and 7-Zip, run
`node tests/fixtures/bzip/check-writer.ts --rust-threaded-stream`.

With native SIMD enabled on supported x86-64 and Arm64 builds, or in the SIMD Wasm artifact, the Rust writer searches
the active move-to-front alphabet 16 bytes at a time. It checks the front byte first and scans a partial final group
with scalar code. The first matching rank determines both the wire symbol and the work charge, so the scalar and SIMD
builds produce the same bytes and charge the same work.

Native callers can open the same writer with `opfs_bzip_write_open`, drain it in caller-owned buffers with
`opfs_bzip_write_step`, and release it with `opfs_close`. All successful statuses can carry bytes, including completion.
The written count identifies the initialized prefix of the output buffer. A refusal leaves the caller's output and
receipt untouched. A later failure can leave previously delivered bytes as an incomplete member, so clients that need
atomic output should stage it until completion. The C ABI declarations describe the limit and receipt layout.

A native binding with threads can also write a complete plaintext span from TypeScript. Use `createNodeNative(addon)` or
opt in with `createFfiNative(path, host, { bzipWriteParallel: true })`, then call
`native.writeBzipParallel(input, capacity, { workers: 4, maxMemoryBytes: 16 * 1024 * 1024 })`. The capacity is the
maximum destination size to allocate for that call. The result contains the owned encoded bytes and the actual peak lane
count. Bindings without the optional symbol leave the method unavailable.

C callers can use `opfs_bzip_write_parallel` for the same buffered operation. It fills the caller's destination and
publishes the work receipt only after all threads join. Treat the destination as scratch if that call fails.

With the OPFS Node-API addon loaded, pass it through `createNodeNative` from `@okikio/opfs/native/node`. Then call
`createBzipEncoder(source, { encoderBackend: "native", native })`. The stream and completion receipt have the same
contract as the portable writer. The native writer closes after completion or once an in-flight read settles on
cancellation. The source remains owned by the caller. Selecting native writing with an older addon reports an
unsupported binding. The portable writer remains the default.

With a built OPFS shared library, call `createFfiNative(path, host, { bzipWrite: true })` from `@okikio/opfs/native/ffi`
and pass the result to the same encoder options. The explicit flag loads the writer symbols and allows older libraries
to keep using other kernels. Keep the library open until the encoder's `finished` promise settles. Disposing the library
also retires any open writer sessions.

Thread-enabled Node-API and FFI bindings can prepare incremental batches. Pass
`{ encoderBackend: "native", native, nativeWorkers: 4 }` to the same encoder. The FFI loader needs
`bzipWriteThreaded: true`. The completion receipt adds `lanes`, the actual peak number of native preparations. Your work
and memory limits can reduce that count. C callers can open this cursor with `opfs_bzip_write_threaded_open` and use the
regular writer-step and close functions. The last word of the step receipt reports peak lanes.

The same native encoder option accepts private Wasm from `createWasmNative`, `createRawEmbeddedWasmNative`, or
`createEmbeddedWasmNative`. Each delivery can use the scalar or SIMD artifact supported by the host. The binding copies
source spans into Wasm and returns owned output after the call. The encoder includes these copies in its memory budget.

To move portable block preparation off the calling thread, register a dedicated module Worker:

```ts
import { serveBzipWriteWorker } from "@okikio/opfs/codec/bzip";

serveBzipWriteWorker(globalThis);
```

Pass a factory for that Worker to the encoder. The factory must return a fresh endpoint because the encoder owns its
lifetime.

```ts
const encoder = createBzipEncoder(source, {
  worker: {
    createWorker: () => new Worker(new URL("./bzip-write.worker.js", import.meta.url), { type: "module" }),
    transport: "transfer",
    workers: 4,
  },
});
```

The encoder defaults to one Worker and accepts up to four. It admits as many concurrent blocks as the work and memory
budgets can cover, then writes the member header, block frames, and final checksum in source order. A tight work grant
can reduce the batch to one block. The source can be read ahead by one admitted batch. Transfer mode moves an owned
copy, leaving the source in the caller's hands. Shared mode reuses one bounded input buffer and requires cross-origin
isolation in a browser. Both modes transfer the results back. The encoder terminates the Worker on completion,
cancellation, failure, or timeout. `finished` waits for retirement and for any borrowed source read to settle. A Worker
grant refusal leaves the current block unpublished.

To prepare blocks in private Wasm, initialize the same Worker handler with one of the native Wasm loaders and set
`backend: "wasm"` in the encoder's Worker options. The endpoint creates one Rust preparation slot on its first request
and reuses it for later blocks.

```ts
import { serveBzipWriteWorker } from "@okikio/opfs/codec/bzip";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

serveBzipWriteWorker(globalThis, () => createEmbeddedWasmNative("scalar"));
```

Both worker transports work with private Wasm. Shared input can be reused across requests, and each Worker copies that
input into its own linear memory before preparation. Each Worker returns owned alphabet and symbol arrays. The writer
still frames blocks and combines their checksums in source order.

For imported shared Wasm memory, register `serveSharedBzipWriteWorker(globalThis)` from `@okikio/opfs/native/shared` in
the Worker entrypoint. Compile a scalar or SIMD shared module with `compileSharedWasm` for a file or
`compileEmbeddedSharedWasm` for an embedded artifact. Pass it to the encoder:

```ts
const encoder = createBzipEncoder(source, {
  worker: { backend: "shared-wasm", module, createWorker, workers: 4 },
});
```

Each encoder owns one imported memory. Each admitted Worker gets its own stack, thread-local state, input, and output
region in that memory. It reads plaintext and writes its result in place. The encoder copies the result after the Worker
finishes, then frames it in source order. The memory policy includes each lane, so tight limits can reduce the number of
Workers. Cancellation retires all endpoints before releasing the arena. This path requires SharedArrayBuffer and a
cross-origin isolated browser context.

## Supported framing and deliberate refusals

The reader accepts one non-randomized `BZh1` through `BZh9` stream. It validates bit-aligned block markers, block CRCs,
the original BWT pointer, the used-byte alphabet, selector MTF values, 2..6 Huffman tables, code lengths 1..20,
fifty-symbol selector groups, symbol MTF, RUNA/RUNB expansion, inverse BWT, final RLE and the combined stream CRC.
Canonical tables are bounded by at most 258 symbols per table, rather than allocating an array indexed by every possible
twenty-bit code. Impossible or oversubscribed codes, selector exhaustion, runaway lengths/runs, invalid BWT positions
and missing RLE count bytes fail without publishing partial block plaintext.

After the combined CRC, the selected profile requires zero bits up to the next byte boundary and an exact match with the
complete source extent. Concatenation, whole trailing bytes, BZip1 and legacy randomized BZip2 blocks are refused. There
is no salvage mode, encryption, or signature verification in this subpath.

Zero padding is an explicit profile choice. The native bzip2 1.0.8 and Python decoders accept the retained diagnostic
with nonzero unused padding bits; 7zz 26.02 returns all payload bytes but exits with a data error. Those receipts remain
visible. This reader follows the stricter zero-padding profile, without claiming that every BZip2 implementation does.

## Resource and CPU policies

The source is borrowed and never closed. Source size, read method, identity, stability and options are captured before
the first asynchronous read. Stability must be exactly `immutable`, `provider` or `caller`; an identity alone is not
evidence of stable bytes. Unknown stability values are rejected even with `allowUnverifiedSource`. That opt-in accepts
mutation risk only when evidence is absent. An optional identity is bounded to 8,192 UTF16 code units.

| Policy             | Default | Implementation ceiling | Meaning                                 |
| ------------------ | ------: | ---------------------: | --------------------------------------- |
| `maxBlockBytes`    | 900,000 |                900,000 | Advertised transformed block capacity   |
| `maxMemoryBytes`   |   8 MiB |                 16 MiB | Decoder-owned typed scratch capacity    |
| `maxBlocks`        |   4,096 |                 65,536 | Data blocks in this stream              |
| `maxSteps`         |  256 Mi |                   1 Gi | Data-dependent kernel work units        |
| `inputChunkBytes`  |  65,536 |                 65,536 | Exact source request quantum; minimum 1 |
| `outputChunkBytes` |  65,536 |                 65,536 | Returned chunk quantum; minimum 1       |

These are finite implementation and caller safety policies, not format maxima or elapsed-time promises. Memory admission
reserves four bytes per advertised transformed byte for the packed BWT table, an input cursor, one output quantum and
65,536 bytes for bounded selectors/tables/counters. It precedes allocation. `memoryBytes` reports this peak typed-buffer
allowance, not process RSS, JavaScript object overhead, source-internal buffers or chunks retained by the consumer.
Input sources may perform hidden transport work outside the exact-range source contract.

The bounded input cursor can prefetch compressed bytes from a later block or footer while resolving a Huffman symbol.
Those bytes count against source work even when the consumer cancels after the first verified output chunk. A prefix
therefore does not promise to fetch only the exact compressed extent of its verified block.

`steps` counts packed bits, Huffman-table construction, MTF moves, transformed fills, inverse BWT visits and expanded
bytes. A compressed-byte bound cannot replace this policy: malformed coding tables can spend work without producing
output. The optional caller-owned `yield()` capability provides scheduling boundaries after finite kernel work and each
emitted chunk. It must return; this is not a background scheduler or wall-clock deadline. Cancellation is checked again
after each source read and scheduling callback, and before emission.

The standard archive limits also apply: defaults are 64 MiB source bytes, 4,096 requests, 64 MiB decoded/inspected work
and 16 MiB returned bytes. `work.decodedBytes` counts transformed bytes, all expanded bytes scanned for block CRC and
expanded bytes replayed for output. A complete read therefore charges plaintext twice in addition to transformed state.
`work.outputBytes` counts only returned chunks. A prefix pays full-block verification plus its emitted replay. Policies
and an optional external `ledger` remain cumulative for the whole decoder; individual pulls cannot reset them. Failed
reservations are not refunded.

## Cancellation has a separate join

The stream uses a zero high-water mark and acquires source bytes only on demand. Cancelling before the first pull
performs no source I/O. Cancellation marks the kernel stopped and returns promptly, even if a source or scheduling
callback reenters and awaits reader cancellation. `finished` remains the authoritative join: it settles only after the
active borrowed callback retires. No further chunk is emitted after cancellation.

Always observe `finished` before closing or reusing a borrowed source that still has an active operation. A source or
`yield` callback must not await `finished` while it owns that operation; that would create a join cycle. A callback can
await reader cancellation instead. If the provider later fails, the failure remains visible through `finished`, even
though a cancelled stream cannot publish another terminal error. External abort also waits for in-flight work to retire
before settling. A source that ignores cancellation and never returns prevents that join from completing.

## Independent evidence

The [historical producer](https://github.com/okikio/opfs/blob/68189c7/tests/fixtures/bzip/produce.py) alternated genuine
native bzip2 1.0.8 and Python `bz2` producers. Native bzip2, Python and 7zz 26.02 independently consume every complete
original payload. The corpus covers all nine levels, empty input, binary data, multiple blocks, run boundaries and a
two-million-byte expansion. The
[fixture receipt](https://github.com/okikio/opfs/blob/68189c7/tests/fixtures/bzip/README.md) pins source/tool/file
evidence and the padding discrepancy. No expected payload is obtained from this decoder.

Current `tests/fixtures/bzip/produce.ts` uses native bzip2 and reciprocal 7-Zip consumption without Python. It records a
new deterministic xorshift input recipe and native-only producer labels. The padding diagnostic retains the actual 7-Zip
exit and complete output, without presuming that another version must reproduce the historical refusal. The old source
remains inert as `produce.py.snapshot`; dated fixture hashes and receipts still describe that original execution, not a
new TypeScript run.

The format and CRC contracts were reconciled against the official
[bzip2 1.0.8 source release](https://sourceware.org/pub/bzip2/bzip2-1.0.8.tar.gz) and
[manual](https://sourceware.org/bzip2/manual/manual.html). The release archive is pinned by SHA-256
`ab5a03176ee106d3f0fa90e381da478ddae405918153cca248e682cd0c4a2269`; exact researched source-file hashes are retained in
the fixture receipt. The source release is evidence, not a production dependency, and no upstream implementation was
copied into this module. Focused runtime checks do not establish browser performance, full format compatibility,
randomized-block support or a published artifact's behavior.

`bench/codec/bzip.bench.ts` measures complete-stream verification and verified-block prefix cancellation for binary,
multiblock and long-run native fixtures. Before timing, every complete decoded byte and each preview prefix is compared
with the independently authored original input. Each sample creates a fresh decoder with finite per-stream policies.
Labels expose source, decoded, returned, block, CPU-step and typed-scratch work. The predecoded Blob baseline only
copies existing plaintext and is a lower bound; it does not perform decompression or integrity checks. These workloads
measure the selected local runtime rather than browser, transport or deployed-provider behavior.
