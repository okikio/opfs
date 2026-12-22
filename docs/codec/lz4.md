# Read and write LZ4 frames incrementally

Use the decoder when an LZ4-compressed file is larger than the preview or output you want to keep. It validates each
block without retaining the entire file. Blocks can reach the caller before the complete frame checksum is known.

```ts
import { createLz4Decoder } from "@okikio/opfs/codec/lz4";

export async function decode(
  input: ReadableStream<Uint8Array>,
  output: WritableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<void> {
  const decoder = createLz4Decoder(input, {
    ...(signal ? { signal } : {}),
    maxSourceBytes: 64 * 1024 * 1024,
    maxDecodedBytes: 64 * 1024 * 1024,
    maxOutputBytes: 64 * 1024 * 1024,
    maxRequests: 4096,
    maxInputChunkBytes: 65536,
    maxBlockBytes: 4 * 1024 * 1024,
    maxBlocks: 100000,
    outputChunkBytes: 65536,
  });
  try {
    // The caller supplies a temporary/quarantined destination if it cannot publish unverified prefixes.
    await decoder.stream.pipeTo(output, { preventClose: true });
    const result = await decoder.finished;
    if (result.status !== "complete") throw new Error("LZ4 decoding stopped before EOF.");
    console.log(result.integrity, result.verifiedBlocks, result.work);
  } catch (reason) {
    // cancel initiates teardown even when pipeTo rejected before acquiring a reader (for example, a locked destination).
    // finished owns the decoder's terminal failure, including cleanup errors.
    await decoder.stream.cancel(reason).catch(() => {});
    try {
      await decoder.finished;
    } catch (terminal) {
      // These are two observations of one decoder failure, not independent release events.
      if (terminal === reason) throw reason;
      throw new AggregateError([reason, terminal], "Destination/pipeline and LZ4 teardown failed.", { cause: reason });
    }
    throw reason;
  }
}
```

The function leaves successful destination closure to the caller. `pipeTo` retains its normal error/abort behavior; if
an application also needs to keep a failed destination open, it must explicitly choose that pipeline policy. The decoder
owns the input reader only after the first pull. It cancels that reader on failure, abort or output cancellation, and
releases its lock before `finished` settles. Merely constructing a decoder starts no reads or background work.

To preview a prefix, read the required chunks and cancel the decoder stream. The returned chunks remain owned by the
caller; cancellation returns `status: "cancelled"` and `integrity: "checksum-pending"`. It does not scan the rest of the
frame or certify its footer. Whole-frame verification requires consuming the stream through successful EOF.

## Supported frame and checksum scopes

This implementation decodes one modern LZ4 version-1 frame with 64 KiB, 256 KiB, 1 MiB or 4 MiB maximum blocks. It
supports compressed and uncompressed blocks, independent blocks, and dependent blocks with an owned 64 KiB history.
Content-size fields are validated as safe unsigned integer values and checked against the decoded total. Overlapping
match copies are supported without reading outside prior history or the current block.

The header checksum always passes before header metadata is accepted. If the frame has block checksums, each stored
block checksum must pass before that block is decoded or released. `verifiedBlocks` counts only these encoded-block
checks. The optional content checksum covers decoded bytes across all blocks; it is verified only after the end marker.
Successful EOF reports `integrity: "checksum-verified"` when that content checksum is present and `"not-provided"`
otherwise. The latter can still have independently verified block checksums. None of these xxHash32 checksums provides
cryptographic authentication or a trusted sender identity.

A later content-checksum failure, declared-size mismatch, truncated footer or trailing frame can occur after earlier
chunks were released. Use a temporary destination and publish only after successful completion when the application
cannot accept that outcome. `finished` rejects terminal parser, producer and cleanup failures; it has an internal
rejection observer so reading output before awaiting it does not create an unhandled-rejection window. Cleanup failures
are retained with the primary failure rather than replaced by a successful cancellation result.

The modern single-frame entrypoint rejects skippable frames, concatenation and trailing bytes. Use the legacy
entrypoints for an LZ4Demo frame. Standalone raw LZ4 blocks use the block kernel.

### Read and write legacy files

Use these entrypoints when a consumer expects the old `lz4 -l` wire format. Legacy frames contain independent 8 MiB
plaintext blocks and may end with a short block. They carry no content size or checksums.

```ts
import { createLegacyLz4Decoder } from "@okikio/opfs/codec/lz4";

export async function readLegacy(source: ReadableStream<Uint8Array>, destination: WritableStream<Uint8Array>) {
  const reader = createLegacyLz4Decoder(source, { maxDecodedBytes: 32 * 1024 * 1024 });
  await reader.stream.pipeTo(destination);
  return await reader.finished;
}
```

`createLegacyLz4Encoder(source, options)` ends at EOF and encodes incompressible blocks as literal sequences.
`createLegacyLz4Decoder` accepts EOF at a block boundary or a final Linux zero word. It reads exactly one frame and
reports `integrity: "not-provided"`. A short nonterminal block, partial size word, or truncated payload rejects
`finished`. The default reader and writer own framing in TypeScript. Supplying `native` alone gives the reader access to
that binding's block kernel.

To let Rust own the entire frame, pass `{ native, frameBackend: "native" }` to the reader or
`{ native, encoderBackend: "native" }` to the writer. Node-API and private scalar or SIMD Wasm expose these sessions
when the artifact supports them. For C ABI, open the library with `createFfiNative(library, host, { lz4Legacy: true })`.
Older artifacts report unavailable capability when a native session is requested. Reader limits and the shared ledger
still admit the decoded extent before Rust expands each block.

Direct C and Wasm callers open the reader with `opfs_lz4_legacy_frame_open(input, decoded, blockBytes, blocks)` and the
writer with `opfs_lz4_legacy_write_open(input, output, blocks)`. The arguments use `uint32_t`. Use the existing frame
step or offer functions and the existing writer step, then close each nonzero handle with `opfs_close`. The per-call
input and output spans remain bounded to 64 KiB. A governed reader can request up to 8 MiB of decoded work in one
admission receipt before it expands the block and returns it in bounded spans.

Rust callers can use `FrameDecoder::new_legacy` and `FrameEncoder::new_legacy` with borrowed scratch, or the
`owned_legacy` constructors with Cargo's `alloc` feature. Drive `step` until `FrameStatus::Done`. Pass
`final_input: true` only for the last input span and retain its unread suffix if the writer or reader needs output
space. On error, discard the bytes written by that call. The Rust writer drains literal data directly from its plaintext
staging span.

For complete buffers, `decode_legacy_frame_parallel` and `encode_legacy_frame_parallel` use one to four scoped native
workers with the Cargo `threads` feature. The caller owns the output and reads the written length from the successful
receipt. Failed calls can leave earlier packets in the destination, so discard the output on failure.

Node-API and C ABI expose the complete-buffer operations as `native.readLegacyLz4FrameParallel` and
`native.writeLegacyLz4FrameParallel`. Pass a byte view, an explicit output capacity up to 64 MiB, and optional limits
and worker count. Both calls return owned bytes and the complete receipt after joining the workers. Enable them for C
ABI with `createFfiNative(library, host, { lz4LegacyParallel: true })`.

Direct C callers use
`opfs_lz4_legacy_frame_read_parallel(input, length, output, capacity, blockBytes, blocks, workers, receipt)` and
`opfs_lz4_legacy_frame_write_parallel(input, length, output, capacity, blocks, workers, receipt)`. Use the same span and
receipt contracts as the modern buffered functions. The legacy reader's `blockBytes` is an admission limit up to 8 MiB.
The legacy writer uses the format's fixed block size.

Use `createParallelLegacyLz4Decoder` and `createParallelLegacyLz4Encoder` to move independent blocks into dedicated
Workers. Supply a fresh Worker per slot and register `serveLz4BlockWorker` or `serveLz4EncodeWorker` in its entry
module. The service uses TypeScript by default and accepts a private scalar or SIMD Wasm initializer. The caller reads
frame words and publishes packets in source order, even when a later Worker replies first. It retires the pool on
completion, cancellation, or failure.

The default `transport: "transfer"` moves owned byte buffers. Select `transport: "shared"` to reuse ordinary
`SharedArrayBuffer` spans in a cross-origin isolated browser. The caller admits the measured plaintext before a Worker
can decode it. A shared lane can reserve slightly more than 8 MiB for the compressed input because a legacy literal
block carries length overhead. The Wasm instance itself uses private memory in either transport.

For imported shared Wasm memory, use `createSharedParallelLegacyLz4Encoder` and `createSharedParallelLegacyLz4Decoder`
from `@okikio/opfs/native/shared`. Supply a shared scalar or SIMD module and Workers running
`serveSharedLz4EncodeWorker` or `serveSharedLz4BlockWorker`. The lanes share one memory and borrow separate input,
output, and scratch ranges. The caller copies the reply before it can reuse those ranges. `createSharedLegacyLz4Decoder`
instead runs the entire Rust reader in one Worker using `serveSharedLz4Worker`. Both reader paths admit decoded bytes
against the caller's ledger, and all paths retire their memory with the Workers.

### Resolve an external dictionary

Supply a resolver to read a frame that refers to preset bytes. The frame header checksum passes before the reader calls
the resolver. A tagged frame includes a numeric ID, which can be zero. For an untagged frame, the resolver receives
`undefined`, so the caller can supply a preset agreed out of band.

```ts
import { createLz4Decoder } from "@okikio/opfs/codec/lz4";

export async function readWithPreset(
  source: ReadableStream<Uint8Array>,
  dictionaries: ReadonlyMap<number, Uint8Array>,
) {
  const reader = createLz4Decoder(source, {
    dictionary: (id) => id === undefined ? undefined : dictionaries.get(id),
  });
  const bytes = new Uint8Array(await new Response(reader.stream).arrayBuffer());
  return { bytes, receipt: await reader.finished };
}
```

A missing tagged preset fails before block decoding. A wrong preset can produce a content-checksum failure after some
output has been released. When a frame has no content checksum, the calling application owns the integrity of its
dictionary selection. The reader snapshots the last 64 KiB of the returned buffer. Independent blocks use that snapshot
for each block, and linked blocks use it as the initial history before the normal 64 KiB window advances. Sequence
readers resolve a new preset for each modern member.

The Rust crate exposes the same selection on `FrameDecoder` and `SequenceDecoder`. Call
`step_with_dictionary(input, output, final_input, resolve)` for streaming, or `offer_with_dictionary` when the caller
grants decoded block space. The resolver takes an `Option<u32>` and returns an `Option<&[u8]>`. For example,
`|id| id.and_then(|id| presets.get(&id).map(Vec::as_slice))` looks up named dictionaries in a map of byte vectors. Keep
its lookup policy available until the reader reaches the final member. A borrowed decoder needs history scratch for the
preset suffix and any linked history. The reader copies the preset before returning to the caller.

With the Cargo `threads` feature, `decode_frame_parallel_with_dictionary` shares the preset suffix across independent
block lanes for a complete buffer and decodes linked frames in order. To use the same TypeScript resolver with the
whole-frame Rust decoder, pass `frameBackend: "native"` or `sequenceBackend: "native"` with a compatible Node-API, C
ABI, or private Wasm backend. Enable `lz4Dictionary: true` alongside `lz4FrameAdmission` or `lz4Sequence` when opening
the C ABI library. An older native artifact without dictionary requests refuses this option when decoding starts.

At the C ABI and Wasm boundary, `opfs_lz4_dictionary(handle, 0, NULL, 0)` enables requests before the first governed
offer. Status 4 requests an out-of-band dictionary and status 5 puts the unsigned ID in the final receipt word. After a
request, pass operation 2 with the dictionary suffix (up to 64 KiB) or operation 1 with no bytes to decline. Then offer
the unconsumed input with the same final flag. The decoder copies the suffix synchronously. A zero-length operation 2
supplies an empty dictionary, which is distinct from declining a named request.

The TypeScript parser can also select dictionaries before calling foreign block kernels. Independent compressed blocks
can run in transferable Workers, ordinary shared-buffer Workers, or shared Wasm lanes. Linked blocks consume earlier
output and run in order.

## Decode a sequence of modern and skippable frames

Use `createLz4SequenceDecoder` when a producer concatenates complete LZ4 frames. The decoder emits the plaintext of the
modern members in order. Empty input and streams of only skippable members produce empty output. A skippable member's
payload counts toward the source budget and is discarded as the input arrives.

```ts
import { createLz4SequenceDecoder } from "@okikio/opfs/codec/lz4";

export async function decodeSequence(input: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const decoder = createLz4SequenceDecoder(input, {
    maxFrames: 32,
    maxSourceBytes: 8 * 1024 * 1024,
    maxDecodedBytes: 16 * 1024 * 1024,
    maxOutputBytes: 16 * 1024 * 1024,
  });
  const bytes = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
  const receipt = await decoder.finished;
  if (receipt.status !== "complete") throw new Error("LZ4 decoding stopped before EOF.");
  return bytes;
}
```

The source, decoded output, request, block and frame counts are cumulative. `maxFrames` defaults to 4,096 and counts
modern and skippable members together. Each producer chunk must fit `maxInputChunkBytes` (64 KiB by default). Linked
history and content checksums restart for each modern member. `frames` counts completed modern members, `verifiedFrames`
counts those with a verified content checksum, and `skippedFrames` and `skippedBytes` count fully consumed skippable
members and their payload bytes. A damaged later member rejects completion even if earlier output reached the caller.

Set `allowLegacy: true` to admit legacy members with the TypeScript sequence cursor. The same option works with
`createParallelLz4SequenceDecoder` and `createSharedParallelLz4SequenceDecoder`. Legacy members end at physical EOF, a
recognized next magic word, or the Linux zero word. The sequence counts those members in `legacyFrames` and charges them
to `maxFrames`, `maxBlocks`, and the same byte budgets as modern members. The default block ceiling rises to 8 MiB in
this mode. Set `maxBlockBytes` explicitly to keep a lower decoded-block limit. A shared Wasm lane still reserves room
for a legacy literal packet and retains a separate preset area for modern members. In Cargo,
`opfs_core::lz4::SequenceDecoder::new_mixed` borrows scratch and `SequenceDecoder::owned_mixed` owns its scratch. Both
report completed legacy frames in `legacy_frames`.

The LZ4 1.10.0 command-line decoder accepted legacy followed by modern, and legacy followed by a skippable record and
another legacy frame. It refused modern followed by legacy in both file and stdin tests. Use modern-only sequences when
consumers need to decode concatenated streams with that version of the command-line tool.

`createParallelLz4SequenceDecoder` accepts the same worker factory and transfer or shared-buffer options as
`createParallelLz4Decoder`. Independent compressed blocks can use those workers across member boundaries, with ordinary
shared buffers growing between jobs if a later member needs more space. Linked blocks decode in order with their
member's history. A private Wasm Worker can accelerate the blocks while TypeScript owns the sequence cursor. Cargo
exposes `opfs_core::lz4::SequenceDecoder` for borrowed and owned scratch with explicit input and output spans.

### Select the Rust sequence reader

Set `sequenceBackend: "native"` and provide a native backend that exposes `createLz4SequenceSession`. Raw, inline and
gzip-embedded private Wasm modules have the same sequence protocol. To admit legacy members, pass `allowLegacy: true`.
Node-API and Wasm detect the mixed protocol separately. When opening a C ABI library with `createFfiNative`, pass
`lz4MixedSequence: true` to load the mixed entry points and `lz4Sequence: true` if you also need modern-only sessions.

```ts
import { createLz4SequenceDecoder } from "@okikio/opfs/codec/lz4";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

export async function readWithWasm(input: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  using native = await createEmbeddedWasmNative();
  const reader = createLz4SequenceDecoder(input, {
    native,
    sequenceBackend: "native",
    allowLegacy: true,
    maxFrames: 32,
  });
  const out = new Uint8Array(await new Response(reader.stream).arrayBuffer());
  if ((await reader.finished).status !== "complete") throw new Error("LZ4 decoding stopped before EOF.");
  return out;
}
```

The public stream charges its own and the caller's shared ledger before granting each measured block. A late failure
leaves output from earlier successful spans available. Use a temporary destination when the consumer requires successful
verification before publishing output.

Direct C callers open with `opfs_lz4_sequence_open(sourceLimit, decodedLimit, blockLimit, blocks, frames)`, then call
`opfs_lz4_sequence_offer(handle, source, length, destination, capacity, final, grant, receipt)`. All scalar arguments
are `uint32_t` and the offer status is `int32_t`. Input and output spans are at most 64 KiB. Separate the immutable
input, writable output and writable 40-byte receipt. A null pointer is valid only for a zero-length input or output.
Pass `UINT32_MAX` until status 3 asks for an exact block grant. Status 1 requests another output span. For status 1 or
3, re-offer the unconsumed input before reading from the source again and preserve the flag on a final suffix. Status 0
requests more input and status 2 confirms physical EOF. Negative statuses leave both writable spans untouched. The
receipt contains little-endian `uint32_t` values in this order:

| Index | Value                                                                    |
| ----: | ------------------------------------------------------------------------ |
|   0–1 | Bytes read and bytes written in this call                                |
|   2–4 | Cumulative decoded bytes, decoded blocks and verified blocks             |
|   5–6 | Complete modern frames and modern frames with verified content checksums |
|   7–8 | Complete skippable members and their payload bytes                       |
|     9 | Exact decoded bytes requested when status is 3                           |

For mixed sessions, use `opfs_lz4_mixed_sequence_open` and `opfs_lz4_mixed_sequence_offer` with the same arguments and a
writable 44-byte receipt. Word 10 counts completed legacy members. Each offer entry point checks that the handle uses
its receipt layout before writing to either span.

Close the handle with `opfs_close` on completion or abandonment. An older backend can still use the portable sequence
reader with its existing block kernels.

## Write a modern LZ4 frame

Use `createLz4Encoder` to write one version-1 frame from a plaintext stream. The portable writer uses independent
blocks. Its default match search stores a block directly when the compressed block would be equal in size or larger.
Choose `strategy: "stored"` to skip match search.

```ts
import { createLz4Encoder } from "@okikio/opfs/codec/lz4";

export async function saveLz4(
  source: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
  contentSize: number,
) {
  const writer = createLz4Encoder(source, { contentSize, blockBytes: 65536 });
  await writer.stream.pipeTo(destination);
  const receipt = await writer.finished;
  if (receipt.status !== "complete") throw new Error("LZ4 output stopped before the footer.");
  return receipt;
}
```

Each frame can declare a 64 KiB, 256 KiB, 1 MiB, or 4 MiB block maximum. Producer chunk boundaries do not change the
encoded block boundaries. The writer includes both block and content checksums by default. Set `contentSize` when the
exact total is known. A mismatch fails the stream before it emits a footer. On failure or cancellation, a destination
may hold a prefix. Write to a temporary destination when consumers require a complete frame before it becomes visible.

The portable encoder starts reading only after output demand reaches the first block. It retains an owned producer
snapshot, one plaintext block, one compressed candidate at most as large as that block, a 64 KiB match table, and one
encoded packet waiting for output demand. The encoder reserves a packet's complete output bytes before allocating it.
`work.sourceBytes` counts acquired plaintext, `work.decodedBytes` counts admitted block input, and `work.outputBytes`
counts admitted encoded packets, including a packet only partially delivered when the caller cancels. `finished` settles
after the source reader has been released.

TypeScript, Cargo, Node-API, C ABI and private Wasm write independent modern frames. Linked compression and dictionaries
are tracked separately.

### Write independent blocks with Workers

Use `createParallelLz4Encoder` when a dedicated Worker can do the match search while the calling thread drains earlier
blocks. Each Worker owns its matcher. The caller keeps the frame header, checksums, and footer in one ordered stream.

```ts
// lz4.worker.ts
import { serveLz4EncodeWorker } from "@okikio/opfs/codec/lz4";

serveLz4EncodeWorker(self);
```

```ts
// lz4.ts
import { createParallelLz4Encoder } from "@okikio/opfs/codec/lz4";

export async function saveLz4(
  source: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
) {
  const writer = createParallelLz4Encoder(source, {
    createWorker: () => new Worker(new URL("./lz4.worker.ts", import.meta.url), { type: "module" }),
    workers: 2,
    transport: "transfer",
  });
  try {
    await writer.stream.pipeTo(destination);
    return await writer.finished;
  } catch (reason) {
    await writer.stream.cancel(reason).catch(() => {});
    throw reason;
  }
}
```

Use the worker URL emitted by your bundler or server. The factory supplies a fresh trusted Worker per slot, and the
encoder terminates each Worker at EOF, on cancellation, or on failure. The limit is four slots, with one block per slot,
and each request defaults to a 30-second reply deadline. With the default transfer mode, the encoder transfers an owned
plaintext buffer; it never detaches the producer's buffer. For an isolated browser context, set `transport: "shared"` to
reuse two block-sized `SharedArrayBuffer` spans per Worker. The caller copies the selected payload into an owned packet
before publishing output and reuses the slot only after reading the reply. When using `strategy: "stored"`, the stream
skips match search and creates no Workers.

#### Use a private Wasm matcher in each Worker

The caller still uses `createParallelLz4Encoder`. Replace the Worker service initializer to select a private scalar or
SIMD Wasm instance. This example selects gzip-embedded scalar Wasm.

```ts
// lz4.worker.ts
import { serveLz4EncodeWorker } from "@okikio/opfs/codec/lz4";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

serveLz4EncodeWorker(self, () => createEmbeddedWasmNative("scalar"));
```

For raw Wasm, initialize with `createWasmNative` and give it the bytes, a response, or a compiled module. For inline
uncompressed Wasm, use `createRawEmbeddedWasmNative`. Choose `"simd"` on hosts with Wasm SIMD support. Each Worker
acquires its own match table and copies its admitted plaintext into private linear memory. Both transfer and ordinary
shared-buffer transports work with these private instances. Ordinary shared-buffer transport still uses separate Wasm
memory per Worker. The service closes the match table and Wasm instance when explicitly stopped, and an owned dedicated
Worker releases its instance when the encoder terminates it.

#### Use one shared Wasm memory for independent blocks

In an isolated browser context, use `createSharedParallelLz4Encoder` to run Rust match search in dedicated Workers that
share one imported Wasm memory. The caller compiles the module once and allocates the arena. Each lane owns disjoint
input, output, stack, thread-local storage, a 64 KiB match table and a completion receipt. It runs one block at a time.
The caller keeps the frame cursor and copies compressed bytes into owned output before it reuses a lane.

```ts
// lz4-shared.worker.ts
import { serveSharedLz4EncodeWorker } from "@okikio/opfs/native/shared";

serveSharedLz4EncodeWorker(self);
```

```ts
// lz4-shared.ts
import { compileEmbeddedSharedWasm, createSharedParallelLz4Encoder } from "@okikio/opfs/native/shared";

export async function saveSharedLz4(
  source: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
) {
  const module = await compileEmbeddedSharedWasm("scalar", "gzip");
  const writer = createSharedParallelLz4Encoder(source, {
    module,
    createWorker: () => new Worker(new URL("./lz4-shared.worker.ts", import.meta.url), { type: "module" }),
    workers: 2,
  });
  try {
    await writer.stream.pipeTo(destination);
    return await writer.finished;
  } catch (reason) {
    await writer.stream.cancel(reason).catch(() => {});
    throw reason;
  }
}
```

Use `compileSharedWasm` with a raw shared Wasm asset, or pass `"inline"` to compile uncompressed embedded bytes. Choose
scalar or SIMD to match the host. The encoder stops the Workers and releases the arena together on completion,
cancellation, timeout, or failure. Each arena belongs to one encode. With stored mode, the encoder skips arena creation
and writes directly in the caller.

### Select the native writer

Set `encoderBackend: "native"` with a backend that exposes `createLz4Writer`. The stream owns the native session and
releases it along with the source reader on EOF, cancellation or failure. It reserves input before submitting each span,
then verifies and charges the cumulative encoded extent before publishing the returned bytes. A failed budget can leave
earlier successful packets in the destination.

```ts
import { createLz4Encoder } from "@okikio/opfs/codec/lz4";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

export async function saveNativeLz4(
  input: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
) {
  using native = await createEmbeddedWasmNative("simd");
  const encoder = createLz4Encoder(input, { native, encoderBackend: "native" });
  await encoder.stream.pipeTo(destination);
  return await encoder.finished;
}
```

The same writer is available from raw, inline and gzip-embedded private Wasm. Node-API detects the class when present. C
ABI clients enable `{ lz4Write: true }` on `createFfiNative`, or use the raw ABI directly. Native limits and declared
sizes fit in unsigned 32-bit fields.

- `opfs_lz4_write_open(inputLimit, outputLimit, blockBytes, blockLimit, flags, contentSize)` returns a handle of type
  `uint32_t`, or zero on refusal. All six arguments are `uint32_t`. Bits 0–3 of `flags` enable fast matching, block
  checksum, content checksum and declared size, respectively. Supply a zero size when the size flag is clear.
- `opfs_lz4_write_step(handle, input, length, output, capacity, final, receipt)` returns `int32_t`. The four scalar
  arguments are `uint32_t`. The input and output spans are at most 64 KiB, and may be null at zero length or capacity.
  The receipt is an exclusive, disjoint writable 24-byte span. Its six little-endian `uint32_t` words are input read,
  output written, cumulative plaintext consumed, cumulative encoded bytes admitted, compressed blocks, and stored
  blocks. Status 0 asks for input, 1 for output space, and 2 confirms the footer was written. Keep the final flag when
  re-offering a suffix. Negative statuses leave both writable spans untouched.
- `opfs_close(handle)` releases a completed or abandoned writer. Output owned by the caller remains valid.

### Write bounded spans from Rust

Use `opfs_core::lz4::FrameEncoder`. The `owned` constructor uses the crate's `alloc` feature. With caller-owned scratch,
use `new` and supply a plaintext block, a compressed candidate, and `MATCH_SLOTS` positions. For stored encoding, the
candidate and positions can be empty. Stored packets drain directly from plaintext scratch. The encoder borrows input
and output only for the duration of each step.

```rust
use opfs_core::lz4::{EncodeError, EncodeLimits, EncodeOptions, FrameEncoder, FrameStatus};

fn encode_lz4(plain: &[u8]) -> Result<Vec<u8>, EncodeError> {
    let options = EncodeOptions { content_size: Some(plain.len()), ..EncodeOptions::default() };
    let blocks = plain.len().div_ceil(options.block_bytes);
    let limits = EncodeLimits {
        input_bytes: plain.len(),
        output_bytes: plain.len().saturating_add(23 + 8 * blocks),
        blocks,
    };
    let mut encoder = FrameEncoder::owned(options, limits)?;
    let mut source = plain;
    let mut buffer = [0; 4096];
    let mut encoded = Vec::new();
    loop {
        let step = encoder.step(source, &mut buffer, true)?;
        source = &source[step.read..];
        encoded.extend_from_slice(&buffer[..step.written]);
        if step.status == FrameStatus::Done {
            return Ok(encoded);
        }
    }
}
```

Mark only a span that ends at EOF as final. When the output fills, keep that flag and re-offer just the unconsumed
suffix. A failure retires the encoder and invalidates the failing call's output span. Earlier successful spans can
contain a partial frame. The match-extension loop uses the scalar implementation by default and can use the
`native-simd` feature on supported ARM64 and x86-64 builds, or SIMD on WASI compiled with `+simd128`.

### Write a complete frame on native Rust threads

With the Cargo feature `threads`, `opfs_core::lz4::encode_frame_parallel` accepts a complete plaintext slice and a
caller-owned destination. It uses up to four scoped workers to search independent blocks. Each worker owns one candidate
and one match table, and waits for the caller to recycle the candidate before starting its next block. The caller writes
complete packets in input order and enforces the output limit. Include `native-simd` to compile the same operation with
target-baseline SIMD match extension.

```rust
use opfs_core::lz4::{EncodeLimits, EncodeOptions, ParallelEncodeError, encode_frame_parallel};

fn encode(input: &[u8], output: &mut [u8]) -> Result<usize, ParallelEncodeError> {
    let options = EncodeOptions { content_size: Some(input.len()), ..EncodeOptions::default() };
    let limits = EncodeLimits {
        input_bytes: input.len(),
        output_bytes: output.len(),
        blocks: input.len().div_ceil(options.block_bytes),
    };
    let output = encode_frame_parallel(input, output, options, limits, 4)?;
    Ok(output.output_bytes)
}
```

Use only the returned prefix on success. On failure, the destination is scratch because earlier packets may have been
written. The function validates the input extent and block count before allocating worker scratch. It joins every
started worker before returning, including on output refusal or thread failure. Stored mode and streams with fewer than
two full blocks use the sequential writer. Use `FrameEncoder` when the input or output arrives in bounded spans.

#### Keep native threading across bounded spans

`ParallelFrameEncoder` uses the same native `threads` feature for producers and destinations that operate in small
spans. The writer stages up to one batch of independent blocks and may ask for input before emitting a data packet. Once
a batch is ready, scoped workers compress it and join inside the current step. Subsequent calls can drain its packets
into short output spans. Each lane reuses its plaintext and candidate storage until the frame finishes.

```rust
use opfs_core::lz4::{
    EncodeLimits, EncodeOptions, EncodeProgress, FrameStatus, ParallelEncodeError, ParallelFrameEncoder,
};

fn write(
    input: &[u8],
    limits: EncodeLimits,
    mut emit: impl FnMut(&[u8]),
) -> Result<EncodeProgress, ParallelEncodeError> {
    let options = EncodeOptions { content_size: Some(input.len()), ..EncodeOptions::default() };
    let mut writer = ParallelFrameEncoder::new(options, limits, 4)?;
    let mut output = [0; 4096];
    for (mut span, eof) in input
        .chunks(8192)
        .map(|span| (span, false))
        .chain(std::iter::once((&[][..], true)))
    {
        loop {
            let step = writer.step(span, &mut output, eof)?;
            span = &span[step.read..];
            emit(&output[..step.written]);
            match step.status {
                FrameStatus::Input => break,
                FrameStatus::Output => continue,
                FrameStatus::Done => return Ok(writer.progress()),
            }
        }
    }
    unreachable!("the last offer marks EOF")
}
```

Resubmit only the unread input when the writer asks for more output. Keep its EOF flag with any unread final suffix.
Capacities and block limits apply across every call. On a terminal error, discard the output from that call and treat
earlier emitted bytes as an incomplete frame. Stored mode and one-worker requests use the sequential writer. The
threaded incremental API is available in Cargo, C ABI and Node-API.

#### Call the threaded writer from Node-API or C ABI

The thread-enabled Node addon exposes `native.writeLz4FrameParallel`. Select the C ABI version with
`createFfiNative(library, host, { lz4WriteParallel: true })`. The managed APIs accept a complete byte view and require
an explicit output capacity of at most 64 MiB. They return an owned frame and its complete input, output and block
counts. Both calls are synchronous and join their native threads before returning.

Pass `dictionary: { bytes, id }` to write a frame with preset history. Omit `id` for an out-of-band preset. The writer
uses the final 64 KiB of `bytes`. Independent blocks reuse that history, while linked blocks use it only for the first
block. With C ABI, select `{ lz4WriteDictionaryParallel: true }` to load both buffered writer symbols. An older Node
addon or C ABI loaded without the preset symbol rejects a supplied dictionary.

```ts
import type { Native } from "@okikio/opfs/native/types";

export function writeLz4(native: Native, input: Uint8Array, capacity: number) {
  const write = native.writeLz4FrameParallel;
  if (!write) throw new Error("This native build has no threaded LZ4 writer.");
  return write(input, capacity, { contentSize: input.length, workers: 4 });
}
```

Direct C callers use
`opfs_lz4_frame_write_parallel(input, length, output, capacity, blockBytes, blocks, flags, size,
workers, receipt)`.
Lengths, flags, and worker count use `uint32_t`. Bits 0 through 3 select fast matching, block checksum, content
checksum, and declared size. Bit 5 selects linked blocks. With bit 3 clear, pass zero for `size`. Keep the initialized
input and output spans and the 24-byte receipt live and disjoint until return. The function returns 2 on success and
writes six little-endian `uint32_t` values in order.

| Index | Value                                                        |
| ----: | ------------------------------------------------------------ |
|   0–1 | Plaintext bytes read and frame bytes written                 |
|   2–3 | Cumulative plaintext bytes admitted and frame bytes admitted |
|   4–5 | Compressed blocks and stored blocks                          |

A negative status leaves the receipt untouched. Treat the output as scratch because the writer can reject a later packet
after writing an earlier one. Node-API and managed C ABI callers receive only successful output.

Direct C callers with a preset use
`opfs_lz4_frame_write_dictionary_parallel(input, length, output, capacity, blockBytes, blocks, flags, size, workers, id, preset, presetLength, receipt)`.
Set bit 4 to include the ID, including ID zero. With bit 4 clear, pass zero for `id`. The preset length is a `uint32_t`
and must be at most 65,536 bytes. Keep the preset readable and separate from the output and receipt until the call
returns. A zero-length preset may have a null pointer.

#### Select threaded incremental encoding in TypeScript

Set `encoderBackend: "native"` and pass `nativeWorkers` from one to four to `createLz4Encoder`. A thread-enabled
Node-API addon provides this capability automatically. Enable it for C ABI with
`createFfiNative(library, host, { lz4WriteThreaded: true })`.

```ts
import { createLz4Encoder } from "@okikio/opfs/codec/lz4";
import type { Native } from "@okikio/opfs/native/types";

export async function saveLz4(
  native: Native,
  source: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
) {
  const writer = createLz4Encoder(source, { native, encoderBackend: "native", nativeWorkers: 4 });
  try {
    await writer.stream.pipeTo(destination);
    return await writer.finished;
  } catch (reason) {
    await writer.stream.cancel(reason).catch(() => {});
    throw reason;
  }
}
```

Each native step is synchronous, bounds the input and output spans to 64 KiB, and joins its threads before returning. An
incomplete batch can request more input before emitting a block. Closing the stream releases the native writer and its
batch. Omitting `nativeWorkers` selects the existing sequential native writer when the native backend is selected.

Direct C callers use `opfs_lz4_write_threaded_open(inputLimit, outputLimit, blockBytes, blocks, flags, size, workers)`.
All arguments are `uint32_t`, and the function returns `0` if it cannot open the writer. Use `opfs_lz4_write_step` with
its existing flags, bounds and 24-byte receipt. The step returns `0` for input, `1` for output, or `2` for completion.
On a negative status it leaves caller output and receipt untouched. Use `opfs_close` to invalidate the handle. A step
already holding the state may finish after a concurrent close. Its caller must keep its buffers live until that step
returns.

## Memory, work and cancellation

Each compressed block is walked once to validate tokens, extended lengths, match references and terminal conditions and
to measure its decoded size. That pass never expands matches. The decoder reserves that decoded size before allocating
the output and then walks tokens again to copy literal and match bytes. This costs two token passes plus checksum work;
it avoids allocating a maximum-size output for a block that the decoded budget would refuse.

The decoder retains at most one owned producer chunk, one encoded block, one decoded block, one 64 KiB history and a
sixteen-byte content-hash tail, plus the current returned chunk. With defaults, the two block buffers can each reach 4
MiB, the producer and returned chunks can each reach 64 KiB, and history can reach 64 KiB. History replacement can
briefly retain the previous and next 64 KiB copies. Producer buffers and downstream queues remain separately owned and
are outside that sum. Input acquisition is checked before making the decoder's copy; it cannot prevent the producer from
allocating its own chunk first.

`maxInputChunkBytes` defaults to 64 KiB. Producers with larger chunks must split them or explicitly raise this finite
policy. `maxBlockBytes` defaults to the 4 MiB implementation ceiling and is checked against the header before allocating
block data. A contiguous encoded extent is also checked against the remaining source allowance, accounting for already
buffered bytes, before that extent is allocated. `outputChunkBytes` defaults to its 64 KiB implementation ceiling.
Source, decoded and returned-byte defaults are each 64 MiB; the upstream-read request limit defaults to 4096, including
the EOF read. The block-count limit defaults to 100000, including empty blocks. A shared archive ledger bounds multiple
decoders and other nested archive operations. Options and the ledger owner are snapshotted when the decoder is created.
There are no refunds after a later failure.

Output admission occurs before publishing the next chunk. The portable parser charges the budget before copying output.
A native backend can stage up to one bounded chunk while the stream checks its exact length against the output budget.
Pull-based backpressure prevents expanding a new block while a previous decoded block still has unread output. A
synchronous block walk cannot be interrupted halfway through; finite block and byte limits bound its work, not elapsed
CPU time. Abort cancels a pending input read, waits for owned cleanup, and rejects the terminal result. The decoder
never closes an application-owned provider or filesystem.

## Write independent blocks with a preset

Pass `dictionary: { bytes, id }` to `createLz4Encoder`. It snapshots the last 64 KiB of the preset before reading the
source. Each independent block starts with that same history and can refer to preset bytes or earlier bytes in the
block. The frame still stores a block when its compressed packet would be larger. When present, the ID is a four-byte
unsigned value, including zero. Omit it if the decoder selects the preset out of band. A tagged frame requires the named
dictionary even when a block was stored.

The Worker writer copies the preset once to each active Worker in transfer or shared-buffer mode. Use
`serveLz4EncodeWorker` with the portable matcher or a private Wasm initializer. With `createSharedParallelLz4Encoder`,
every lane reads one immutable preset in the shared arena. A decoder uses the existing `dictionary(id)` resolver to
supply the same bytes.

In Rust, pass `EncodeDictionary { id, bytes }` to `FrameEncoder::new_with_dictionary` for borrowed scratch or
`FrameEncoder::owned_with_dictionary` for owned scratch. Use `encode_frame_parallel_with_dictionary` for a complete
buffer or `ParallelFrameEncoder::with_dictionary` for incremental native threads.

Set `encoderBackend: "native"` with a compatible Node-API, C ABI, or private Wasm artifact to run the whole-frame writer
in Rust. Enable `lz4WriteDictionary: true` when opening the C ABI library. Node-API and the thread-enabled C ABI also
accept `nativeWorkers` with a preset. The private Wasm writer works serially. An older binary without dictionary entry
points needs a rebuild before accepting these options.

Direct C and Wasm callers open with
`opfs_lz4_write_dictionary_open(sourceLimit, outputLimit, blockLimit, blocks, flags, size, id, preset, length, workers)`.
Set bit 4 of `flags` to include the Dict-ID. When the bit is clear, pass zero for `id`. Pass the final 64 KiB of the
preset at most. Use zero for `workers` for the serial writer, or one to four with a threaded C build. The open call
copies the preset. Use the existing `opfs_lz4_write_step` and `opfs_close` calls on the returned handle.

## Write linked blocks

Set `blockMode: "linked"` when the input repeats across block boundaries. The default remains independent blocks. The
first block starts with the supplied preset, if any. Each later block starts with the final 64 KiB of the previous
plaintext block, including when that block was stored. The preset ID still describes the first block's history.

The portable, native, and Wasm Worker writers support this option. Parallel writers acquire plaintext in order, so they
can search blocks concurrently while committing packets in frame order. Native buffered writers borrow preceding
plaintext directly. Incremental native writers retain the last block's suffix between batches. Worker writers reserve a
separate window for each active job before transferring or copying its plaintext. A linked reader follows the references
in order.

In Rust, use `FrameEncoder::new_linked` with caller-owned history scratch or `FrameEncoder::owned_linked` with owned
scratch. `ParallelFrameEncoder::linked` and `encode_frame_parallel_linked` support native threads. Direct C and Wasm
callers set bit 5 of the writer flags. Bit 4 still marks the presence of a dictionary ID on the preset open call.

## Choose where a stream decodes

`createLz4Decoder` uses the portable frame parser by default. To run the frame parser locally in Rust, pass
`{ frameBackend: "native", native }` with an admission-capable Node-API, C ABI or private Wasm backend. Keep that
backend open until `finished` settles. The native ABI limits total encoded and decoded bytes to 4 GiB minus one byte per
frame.

To move decoding off the calling thread, place this in a dedicated module Worker named `lz4.worker.ts`:

```ts
/// <reference lib="webworker" />
import { serveSharedLz4Worker } from "@okikio/opfs/native/shared";

serveSharedLz4Worker(globalThis);
```

Create a reader on the calling side:

```ts
import { compileEmbeddedSharedWasm, createSharedLz4Decoder } from "@okikio/opfs/native/shared";

export async function openLz4(source: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const module = await compileEmbeddedSharedWasm("scalar");
  return createSharedLz4Decoder(source, {
    module,
    signal,
    createWorker: () => new Worker(new URL("./lz4.worker.ts", import.meta.url), { type: "module" }),
  });
}
```

Consume the returned stream and await `finished` as in the portable example. The module must import shared Wasm memory.
In a browser, the page must be cross-origin isolated. Each stream owns one Worker and one memory arena. The caller's
ledger grants the exact decoded extent of each block before the Worker expands it, and returned chunks have their own
buffers. Cancellation, abort, a failed reply, or expiry of `replyTimeoutMs` retires that Worker and arena. Linked blocks
decode in order so they can reference earlier plaintext.

Use `createSharedLz4SequenceDecoder` with the same Worker service for streams that contain multiple modern, skippable or
opt-in legacy members. It accepts `allowLegacy` and `maxFrames` and reports cumulative counts on `finished`. Both shared
readers accept the usual `dictionary(id)` resolver. The calling thread picks a preset after the Worker verifies the
descriptor. The transport copies at most the last 64 KiB into the shared input span and waits for the Worker to copy it
into decoder history before reusing the span. This transfer does not count as compressed source input. When a later
member's resolver declines a required preset, output already returned for earlier members remains available and
`finished` rejects.

## Decode independent blocks with several Workers

Use `createParallelLz4Decoder` when the producer writes independent blocks. The stream can keep two admitted blocks in
flight by default. Set `workers` to a value from one to four to control how far it may read ahead and how many Worker
endpoints it can own. The source may continue to supply input as results arrive. A later input read cannot delay a
completed head block.

Place the Worker service in `lz4-block.worker.ts`.

```ts
/// <reference lib="webworker" />
import { serveLz4BlockWorker } from "@okikio/opfs/codec/lz4";

serveLz4BlockWorker(globalThis);
```

A private Wasm module needs an initialization function in each Worker. Use
`serveLz4BlockWorker(globalThis, () => createEmbeddedWasmNative("simd"))` with `createEmbeddedWasmNative` imported from
`@okikio/opfs/native/embedded`. The service registers first so a job sent during Wasm startup waits for initialization.

```ts
import { createParallelLz4Decoder, type Lz4DecoderType } from "@okikio/opfs/codec/lz4";

export function openLz4(source: ReadableStream<Uint8Array>): Lz4DecoderType {
  return createParallelLz4Decoder(source, {
    workers: 2,
    createWorker: () => new Worker(new URL("./lz4-block.worker.ts", import.meta.url), { type: "module" }),
  });
}
```

The stream verifies checksummed encoded blocks and measures their decoded sizes before transferring them. Only its own
encoded snapshots are detached. Stored blocks stay in the stream, and linked frames decode locally in order without
opening Workers. Each slot can hold one encoded block or its result, with a bounded overlap while the Worker is
decoding. Native backends also own their private scratch. Replies can arrive out of order. The stream emits and hashes
them in frame order, then validates the footer and EOF. A failed budget charge sends no job for that block. Earlier
blocks can still reach the reader, and `finished` observes the ordered failure or final checksum result. On early
cancellation, admitted read-ahead work remains charged.

### Reuse ordinary shared buffers

Pass `transport: "shared"` to `createParallelLz4Decoder` with the same Worker service. Each compressed-block slot uses
one ordinary `SharedArrayBuffer` with separate encoded input and decoded output spans. Each span reserves the declared
block maximum. The stream copies its admitted input into the slot and publishes its readiness. The Worker releases the
result after decoding, and the stream copies those bytes into its own buffer before slot reuse. Reader-held chunks
remain valid after the Worker accepts another block.

The portable kernel can decode directly into the shared output span. A private Wasm Worker retains its own linear memory
and copies the decoded bytes back into the shared span. Browsers require a cross-origin isolated context. The default
`"transfer"` mode continues to work where ordinary shared buffers are unavailable.

## Schedule independent blocks in shared Wasm memory

When the host supports shared Wasm, `createSharedParallelLz4Decoder` runs the same ordered block stream across one
shared arena. Put the following in `shared-lz4-block.worker.ts`.

```ts
/// <reference lib="webworker" />
import { serveSharedLz4BlockWorker } from "@okikio/opfs/native/shared";

serveSharedLz4BlockWorker(globalThis);
```

Use a compiled shared module on the calling side. The example loads a scalar module embedded in the package.

```ts
import { compileEmbeddedSharedWasm, createSharedParallelLz4Decoder } from "@okikio/opfs/native/shared";

export async function openLz4(source: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const module = await compileEmbeddedSharedWasm("scalar");
  return createSharedParallelLz4Decoder(source, {
    module,
    signal,
    workers: 2,
    createWorker: () => new Worker(new URL("./shared-lz4-block.worker.ts", import.meta.url), { type: "module" }),
  });
}
```

Each slot has separate input and output spans, stack, and thread-local storage. The stream allocates the complete arena
before dispatch and sizes each span from the frame's declared block maximum. Larger blocks and higher Worker counts
increase this reservation even when the payload is small. Workers write into their own lanes. The reader copies
completed output into owned chunks before reuse and emits it in order. The browser context must be isolated. Workers and
memory are acquired only for compressed independent blocks. Linked frames use the sequential parser, and stored blocks
are read directly. The stream retires its entire arena on EOF, cancellation or failure.

### Read a sequence with the shared Wasm block pool

Use `createSharedParallelLz4SequenceDecoder` with the same Worker service. TypeScript owns the sequence cursor and
verifies member checksums. Wasm Workers expand independent compressed blocks into their own spans of one shared linear
memory.

```ts
import { compileEmbeddedSharedWasm, createSharedParallelLz4SequenceDecoder } from "@okikio/opfs/native/shared";

export async function openLz4Sequence(source: ReadableStream<Uint8Array>) {
  const module = await compileEmbeddedSharedWasm("simd");
  return createSharedParallelLz4SequenceDecoder(source, {
    module,
    maxFrames: 32,
    maxBlockBytes: 1024 * 1024,
    createWorker: () => new Worker(new URL("./shared-lz4-block.worker.ts", import.meta.url), { type: "module" }),
  });
}
```

The first independent compressed block acquires the arena. To accommodate larger later members, each Worker gets two
spans sized to `maxBlockBytes` (4 MiB each by default), plus its own stack and thread-local storage. Set a lower ceiling
when the input's block declarations permit it. The stream reuses the same spans for every compatible member, including
after linked and skippable members. A declaration above the ceiling fails before that member dispatches any block. EOF,
cancellation and failure all release the source reader and terminate the Workers before the receipt settles.

## Decode a complete frame on native threads

Cargo consumers can enable the `threads` feature and call `opfs_core::lz4::decode_frame_parallel`. Pass the complete
encoded frame, a caller-owned output span, the ordinary `FrameLimits`, and a worker count from one to four. The reader
admits at most sixteen blocks per batch and hands scoped threads disjoint output ranges. It joins those threads before
hashing or accessing the destination. Linked frames and the one-worker setting reuse the sequential frame reader. Output
is scratch after a failure. A successful `FrameProgress` confirms EOF, the footer, and the valid decoded prefix.

A thread-enabled Node-API addon exposes `native.readLz4FrameParallel`. For C ABI consumers, enable the optional symbol
with `createFfiNative(library, host, { lz4FrameParallel: true })`. Both managed adapters require an explicit output
capacity up to 64 MiB and return owned bytes only after verification. The call blocks until the workers join. Use the
streaming adapters for incremental output or off-thread host execution.

```ts
import type { Native } from "@okikio/opfs/native/types";

export function decodeFrame(native: Native, wire: Uint8Array, capacity: number) {
  if (!native.readLz4FrameParallel) throw new TypeError("This build lacks native LZ4 thread support.");
  return native.readLz4FrameParallel(wire, capacity, { workers: 2 }).bytes;
}
```

The C export `opfs_lz4_frame_read_parallel` borrows the immutable source and writable destination for the duration of
one call. They must be disjoint from each other and from the writable 32-byte receipt. It writes the receipt and returns
status 2 only after successful completion. Discard the destination on a negative status.

## Use the native frame reader

Cargo consumers can open `opfs_core::lz4::FrameDecoder` with borrowed encoded-block, plaintext-block and history
scratch. The `alloc` feature also exposes `FrameDecoder::owned`, which grows each buffer only after admitting the actual
extent. Both use the same state machine and accept a bounded source span and writable output span per call. Only
successful physical EOF confirms the complete frame and optional footer checksum.

The Wasm and Node-API adapters expose `native.createLz4FrameDecoder` when their artifacts support it. For C ABI, pass
`{ lz4Frame: true }` to `createFfiNative`. Use the low-level reader when the caller already owns input and output
scheduling. The Web Streams API above continues to own producer cancellation and shared archive ledgers.

```ts
import type { Native } from "@okikio/opfs/native/types";

export function decodeFrame(native: Native, wire: Uint8Array) {
  if (!native.createLz4FrameDecoder) throw new TypeError("This backend lacks the LZ4 frame reader.");
  using decoder = native.createLz4FrameDecoder({ maxSourceBytes: wire.length, maxDecodedBytes: 4 * 1024 * 1024 });
  const chunks: Uint8Array[] = [];
  let read = 0;
  while (true) {
    const end = Math.min(wire.length, read + 65536);
    const next = decoder.step(wire.subarray(read, end), 65536, end === wire.length);
    read += next.read;
    if (next.bytes.length) chunks.push(next.bytes);
    if (next.status === "done") return { chunks, header: next.header, verifiedBlocks: next.verifiedBlocks };
  }
}
```

After each step, advance by the returned input count and resupply the unconsumed suffix. Preserve the final flag while
draining that suffix. The decoder can hold one encoded block, one decoded block and at most 64 KiB of linked history.
Stored blocks drain from encoded scratch. Only linked blocks use history, and independent streams have separate state.

If a caller shares its decoded-byte budget with other operations, use `offer` instead of `step`. An `"admit"` receipt
reports the next block's exact decoded extent. Charge `decodedBlockBytes` to the shared budget before passing it as the
next call's grant. An empty data block still needs an explicit zero grant. Dispose the decoder if admission fails.
Preserve the EOF flag and resubmit the unread suffix as with `step`. C ABI callers enable this method with
`{ lz4FrameAdmission: true }`; the original `lz4Frame` option continues to load older frame libraries.

The C and Wasm functions are `opfs_lz4_frame_open`, `opfs_lz4_frame_step` and `opfs_close`. Open takes maximum source
bytes, decoded bytes, block bytes and data blocks as four unsigned 32-bit counts. Each step accepts up to 64 KiB of
input and output. Supply a separate, writable 32-byte receipt. Its little-endian words are consumed and written
prefixes, cumulative decoded bytes, data blocks, verified blocks, flags, block size, and content size. Flags from low to
high indicate a verified header, independence, block checksum, content checksum and a present content size. Status 0
requests input, 1 requests output, and 2 confirms EOF. A negative status leaves both output spans untouched.

## Independent evidence and format sources

The historical `tests/fixtures/lz4/create.py.snapshot` used the signed Debian LZ4 CLI to produce independent/dependent
frames, all four maximum block sizes, raw data blocks, empty content and checksum variants. It compares every original
payload through the C `LZ4F_decompress` API separately from the CLI. A repeated pseudorandom 65000-byte period fits the
maximum match distance and forces cross-block history use. `xxhsum -H0` supplies full expected xxHash32 values at
byte/stripe boundaries. The package adds neither tool as a runtime dependency. Native producer/consumer version strings
and original full payloads remain in the fixture JSON; provenance pins each file and archive hash.

The producer used signed Debian `lz4` package `1.9.4-1` and `xxhash` package `0.8.1-1` on arm64. Its local base image is
diagnostic provenance, not a publicly pullable complete producer pin. The source implementation follows the immutable
[LZ4 frame specification](https://github.com/lz4/lz4/blob/ebb370ca83af193212df4dcbadcc5d87bc0de2f0/doc/lz4_Frame_format.md),
[LZ4 block specification](https://github.com/lz4/lz4/blob/ebb370ca83af193212df4dcbadcc5d87bc0de2f0/doc/lz4_Block_format.md)
and
[xxHash specification](https://github.com/Cyan4973/xxHash/blob/bbb27a5efb85b92a0486cf361a8635715a53f6ba/doc/xxhash_spec.md).
The implementation is written from those format rules; it does not copy an upstream decoder or hash implementation.

## Reproduce the decoder workloads

Run `BENCH_JSON=1 mise run bench:local -- bench/codec/lz4.bench.ts` on a quiet machine to retain Mitata distributions
for twelve warm workloads. The fixtures cover independent blocks, dependent history, overlapping matches and raw blocks.
Each complete decode compares 4 KiB and 64 KiB output chunks, while a separate 4 KiB-prefix workload awaits
cancellation. Full-byte and terminal-state oracles run before timing, and timed consumers discard output without
retaining a complete decoded file. Labels include actual source, decoded and returned byte counts.

The 4 KiB policy is a comparison baseline for chunk policy, not an independent codec or a performance acceptance target.
Prefix cancellation and complete footer verification perform different work. These fixed fixtures do not measure cold
imports, remote I/O, engine peak heap or application queues. CI retains raw JSON and stderr alongside other archive
benchmark evidence; there is no universal throughput, speedup or memory-regression claim. Compare the same named cases
on recorded baseline and candidate revisions before changing the default policy, keeping semantic and cleanup tests as
required gates.
