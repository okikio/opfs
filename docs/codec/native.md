# Stream compressed bytes and TAR members

Use gzip, zlib-framed `deflate`, unframed `deflate-raw`, or optional Brotli/Zstandard codecs without collecting an
archive. `compressStream()` and `decompressStream()` return Web byte streams. `createCompressedTar()` and
`scanCompressedTar()` compose those codecs with the [TAR writer and visitor](../archive/tar.md). A late TAR member still
requires sequential decompression of preceding bytes; these APIs do not provide compressed random access or resume
checkpoints.

This example writes a gzip TAR, then consumes a selected member. Both layers have explicit byte limits:

```ts
import { createCompressedTar, scanCompressedTar } from "@okikio/opfs/archive/tar/compress";

const output = createCompressedTar(
  [
    { name: "notes/hello.txt", size: 5, body: new Blob(["hello"]).stream() },
  ],
  "gzip",
  {
    tar: { maxSourceBytes: 1024, maxDecodedBytes: 1024, maxOutputBytes: 16 * 1024 },
    compression: { maxSourceBytes: 16 * 1024, maxDecodedBytes: 16 * 1024, maxOutputBytes: 16 * 1024 },
  },
);
const result = await scanCompressedTar(output, "gzip", async (entry, body) => {
  if (entry.name === "notes/hello.txt") {
    const decoder = new TextDecoder();
    for await (const bytes of body) console.log(decoder.decode(bytes, { stream: true }));
    console.log(decoder.decode());
  }
}, {
  compression: { maxSourceBytes: 16 * 1024, maxDecodedBytes: 16 * 1024, maxOutputBytes: 16 * 1024 },
  tar: { maxSourceBytes: 16 * 1024, maxDecodedBytes: 1024, maxOutputBytes: 1024, maxEntries: 100 },
});
console.log(result.complete, result.compression.integrity);
// true, "gzip-crc32"
```

TAR end blocks occur before the compression footer. After a complete TAR traversal, `scanCompressedTar()` continues to
decoder EOF, discarding remaining TAR record padding under the compression budgets. This final drain checks gzip CRC32
and uncompressed size, or zlib Adler32, against the decoded content. A corrupt/truncated footer rejects the operation
even when all TAR visitors already ran. Consumer side effects are not rolled back: stage important writes and publish
them only after the returned result succeeds.

For an early preview, stop iterating a body and return `false` from the visitor. Set `tar.bodyChunkBytes` to bound each
selected output view, as described in the TAR guide. Early stopping cancels the decoder instead of checking the
remaining compressed stream. It returns `complete: false` and
`compression: { complete: false, integrity: "pending", ... }`. Already admitted codec output and producer read-ahead
still count. A checksum is not authentication; use a separately verified hash/signature or an authenticated encryption
format when adversarial content matters.

## Use an individual codec

```ts
import { compressStream, decompressStream } from "@okikio/opfs/codec/native";
import { createFormatLedger } from "@okikio/opfs/archive/tar";

const ledger = createFormatLedger({
  maxSourceBytes: 1024 * 1024,
  maxDecodedBytes: 4 * 1024 * 1024,
  maxOutputBytes: 4 * 1024 * 1024,
});
const compressed = compressStream(new Blob(["hello"]).stream(), "deflate");
const plain = decompressStream(compressed, "deflate", { ledger, outputChunkBytes: 1024 });
await plain.pipeTo(
  new WritableStream({
    write(bytes) {
      console.log(bytes);
    },
  }),
);
console.log(ledger.inspect());
```

The format is explicit. `deflate` means an RFC1950 zlib header, DEFLATE payload and Adler32 footer; it is not raw
DEFLATE. `deflate-raw` means the RFC1951 bitstream alone. No format sniffing, fallback dependency or runtime-specific
import is used. Native codec availability is checked when the function is called, before acquiring a producer reader.
Unsupported profiles use `FormatError` with `code: "unsupported-profile"`; byte-policy failures use `"budget-exceeded"`.
Native codec failures retain their error. Independent footer mismatches use `"checksum-mismatch"`.

When `DecompressionStream` is absent, gzip, zlib and raw DEFLATE reads use a TypeScript decoder with Web Streams and
typed arrays. It reads one stream and rejects bytes after the member or final block. Its DEFLATE history is bounded by
32 KiB and zlib may declare a smaller window. The decoder checks zlib Adler32 or gzip CRC32/ISIZE at EOF. Output views
are at most 64 KiB, further limited by `maxCodecChunkBytes` and `outputChunkBytes`. Source, request, decoded and output
limits apply to this path.

For a zlib stream that uses a preset dictionary, pass the original dictionary bytes when opening the decoder.

```ts
import { decompressStream } from "@okikio/opfs/codec/native";

export function unpack(input: ReadableStream<Uint8Array>, dictionary: Uint8Array) {
  return decompressStream(input, "deflate", {
    zlibDictionary: dictionary,
    maxDecodedBytes: 16 * 1024 * 1024,
  });
}
```

OPFS computes the identifier over the complete dictionary at stream creation and copies at most its last 32 KiB. The
decoder checks the identifier before releasing plaintext, then uses only the suffix permitted by the zlib header. The
Adler32 footer covers decoded plaintext. Wait for successful stream closure before treating the plaintext as complete. A
stream that requires a dictionary reports `unsupported-profile` when the caller omits it and `checksum-mismatch` when
the identifier differs. These checks follow [RFC 1950](https://www.rfc-editor.org/rfc/rfc1950).

To write a dictionary-backed zlib stream, use the same option on `compressStream`. The writer retains the last 32 KiB of
the dictionary, hashes all of it for the identifier, and looks for matches against that history in the first 16 KiB
block. Later blocks use their own matches. Each block falls back to stored bytes when fixed Huffman coding would need
more space. Only the payload contributes to the trailer. The caller must give decoders the original dictionary. An empty
dictionary produces an ordinary zlib stream.

```ts
import { compressStream } from "@okikio/opfs/codec/native";

export function pack(input: ReadableStream<Uint8Array>, dictionary: Uint8Array) {
  return compressStream(input, "deflate", {
    zlibDictionary: dictionary,
    maxOutputBytes: 16 * 1024 * 1024,
  });
}
```

A backend with `createZlibDictionaryEncoder` can write the stream. The portable writer covers hosts without that
constructor. Use `portableCompression: "fixed"` to select the portable sequential writer. With `parallelDeflate`, only
the first batch receives the retained history. The stream owner writes the identifier, joins the block candidates in
input order, and accounts for the wrapper in the output budget.

Pass `{ concatenatedGzip: true }` to `decompressStream(source, "gzip", options)` to read a series of gzip members
through the selected decoder. It validates each header and trailer separately, discards the previous member's DEFLATE
history, and shares the byte and request budgets across the complete input. Earlier decoded output is only a prefix.
Wait for the stream to close successfully before treating the sequence as complete.

Set `maxBlocks` on `decompressStream` to cap DEFLATE work independently of decoded size. Empty blocks count too. The cap
applies to raw DEFLATE, zlib, and gzip. All gzip members share the same cap even though each has its own history and
trailer. An explicit cap uses the portable decoder or an injected OPFS decoder that accepts the limit. The runtime's
`DecompressionStream` cannot report block counts. The shared Wasm reader accepts the same option.

```ts
import { decompressStream } from "@okikio/opfs/codec/native";

export async function readMembers(input: ReadableStream<Uint8Array>, output: WritableStream<Uint8Array>) {
  await decompressStream(input, "gzip", {
    concatenatedGzip: true,
    maxBlocks: 4096,
    maxDecodedBytes: 16 * 1024 * 1024,
  }).pipeTo(output);
}
```

If the stream needs another block after the cap, it fails with `budget-exceeded` and releases the producer. A consumer
that publishes output before successful closure can still have a prefix when the stream fails.

When the host has no encoder for raw DEFLATE, zlib or gzip, OPFS tries fixed-Huffman LZ77 matches within each 16 KiB
block. It stores the block when the fixed representation would take more space. The portable output is deterministic
across producer chunk boundaries and stays within the size of the corresponding all-stored stream. A chunk can include
the last partial byte from the preceding block, so allow up to 16 KiB plus six bytes for `maxCodecChunkBytes`. Read
through EOF for the final block and footer. Brotli and Zstandard require host codecs.

Set `portableCompression: "fixed"` on `compressStream()` to select this writer explicitly. Select `"stored"` for the
byte-identical stored profile shared with the Rust writer. Both explicit strategy choices select TypeScript when a host
or injected native encoder is available. For `createCompressedTar()`, put this option under `compression`. ZIP method-8
writes, WARC gzip records and WACZ ZipNum members share the same portable fallback.

The host wrapper independently checks zlib header constraints, rejects dictionary streams without the explicit option,
and computes Adler32 as output arrives. It independently computes gzip CRC32/ISIZE too; the native codec owns gzip
optional-header parsing and DEFLATE decoding. Those checks use constant-size checksum/trailer state. They do not replace
a structural DEFLATE parser or cryptographic verification. Successful gzip/zlib EOF establishes the applicable
plaintext/footer checksum scope, not canonical encoding or authentication of metadata.

Raw DEFLATE has no checksum. `scanCompressedTar()` therefore reports `compression.integrity: "none"` for raw input, even
at native EOF. On Deno 2.9.8 the native raw decoder can return shortened plaintext and EOF for a truncated final block;
native EOF does not independently prove structural DEFLATE completeness. TAR end markers also do not prove the absence
of truncated later raw content. Callers that require complete raw bytes must check a trusted expected length/hash or use
an appropriate framed profile. Zlib checksum validation was added because the same runtime's native zlib decoder alone
also accepted corrupt/missing Adler32 bytes. Tests record these native differences without requiring other engines to
share them.

### Read through a dedicated Worker with shared Wasm

Use `decompressSharedDeflate` from `@okikio/opfs/native/shared` to run the same sequential decoder in a dedicated
Worker. The caller supplies a compiled module that imports shared Wasm memory. Browsers need a cross-origin isolated
page and an isolated Worker entrypoint. The raw, inline and gzip-embedded artifacts are available in scalar and SIMD
builds.

```ts
// inflate.worker.ts
import { serveSharedDeflateWorker } from "@okikio/opfs/native/shared";

serveSharedDeflateWorker(self);
```

```ts
import { compileEmbeddedSharedWasm, decompressSharedDeflate } from "@okikio/opfs/native/shared";

export async function unpack(source: ReadableStream<Uint8Array>, dictionary: Uint8Array) {
  const module = await compileEmbeddedSharedWasm("scalar", "gzip");
  return decompressSharedDeflate(source, "deflate", {
    module,
    zlibDictionary: dictionary,
    maxDecodedBytes: 16 * 1024 * 1024,
    createWorker: () => new Worker(new URL("./inflate.worker.ts", import.meta.url), { type: "module" }),
  });
}
```

The same reader accepts raw DEFLATE, ordinary zlib and gzip. Use `concatenatedGzip: true` for a sequence of gzip
members. The producer and Worker stay idle until the reader requests output. Each stream uses one decoder history, one
shared input span and one shared output span. Output chunks are copied into owned buffers before the next Worker step,
so consumers may keep or transfer them. Source, decoded and request limits still apply.

Use `signal` or cancel the readable to stop decoding. A Worker reply timeout defaults to 30 seconds and is configurable
through `replyTimeoutMs`. The stream retires its dedicated Worker and drops the entire arena on close, failure, or
cancellation. Read through EOF to verify the final block and the applicable trailer.

## Budgets and ownership

Each operation uses finite `FormatLimitsType` defaults: 64 MiB source bytes, 4096 producer reads, 64 MiB decoded bytes
and 16 MiB output bytes. During compression, source/decoded work counts plain input and output counts encoded bytes.
During decompression, source counts compressed input, decoded counts entire codec output chunks and output counts
delivered views. A small selected output can require more decoded work than it returns. Producer EOF attempts and empty
chunks count against the request budget.

Additional compression options are:

| Option               | Default    | Boundary                                                                                                                        |
| -------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `maxBlocks`          | See below  | Decoding only. Explicit cap from 0 to 1,048,576 for the whole raw DEFLATE, zlib, or gzip stream.                                |
| `maxChunkBytes`      | 64 KiB     | An acquired producer chunk. A larger chunk is rejected after receipt; its producer controls that allocation.                    |
| `inputChunkBytes`    | 1024 bytes | One native write after splitting producer chunks. Maximum 64 KiB. Smaller writes limit admitted work per native transform step. |
| `maxCodecChunkBytes` | 4 MiB      | A native output chunk, checked after native allocation and before delivery.                                                     |
| `outputChunkBytes`   | 64 KiB     | One delivered view. Output views can be smaller than the retained native chunk.                                                 |

When omitted, Rust-backed DEFLATE streams use their binding default of 1,048,576 blocks. Host and portable reads use
their existing byte and request budgets.

Native codec state and internal queues are opaque. These bounds control this library's producer retention, submitted
input, admitted decoded work and delivered output. They are not a hard bound on memory already allocated inside the
native codec, upstream memory, CPU time or wall-clock duration. Producer chunks are split without collecting the input;
one acquired producer chunk and one acquired native output chunk can be retained. While waiting for native output the
codec can require more input or buffer internally. Once this wrapper retains an output chunk, further producer reads
wait for renewed output demand, apart from an already active step. `Blob.stream()` chunk sizes vary by runtime: a large
Blob can require a caller-owned bounded producer or an explicit larger `maxChunkBytes`. Large PAX metadata emitted by a
TAR writer is also subject to the compression producer limit.

Compressed TAR options keep `compression` and `tar` policy separate. `result.work` reports TAR parsing/selected payload
work; `result.compression.work` reports compressed acquisition, total expanded bytes and decoder delivery, including the
footer drain. Layer counters overlap by design: expanded bytes are codec output and TAR input. Do not add them and call
the sum physical network traffic. A caller-owned `ledger` can aggregate reservations across operations or layers, but
will count each layer's declared work. Reservations are not refunded after failure.

No source reader is acquired until the returned codec stream is pulled. Once acquired, the operation owns its reader,
awaits cancellation on stop/error/abort, and releases locks before completion. Compression factories themselves do not
open files or acquire credentials. Cancelling an output before its first pull leaves the unacquired producer untouched.
Errors preserve the primary source/codec failure and independently observed cleanup failures. `signal` is cooperative:
an upstream cancellation hook must settle. There is no forced deadline or hidden retry.

`scanCompressedTar()` and `createCompressedTar()` accept one top-level `signal` and combine it with any layer signals.
This authority reaches TAR consumption/production and the final decoder drain. A stream or body is consumed once;
retrying requires a new source and, for writing, a new entry sequence/body streams. These operations do not publish a
transfer checkpoint or guarantee rollback of output already emitted.

## Evidence

The historical `tests/fixtures/compression/create.py.snapshot` used Python 3.9.6 stdlib gzip/zlib 1.2.12 to produce
inert independent gzip, zlib, raw-DEFLATE, expansion and compressed-PAX-TAR fixtures. `independent.json` records
compressed-byte SHA-256 hashes and a complete payload oracle. The TAR bytes come from the independently produced TAR
fixtures, not this writer. `tests/codec/native.test.ts` checks split input, every output byte, corruption/truncation,
limits, foreign native bytes, backpressure, abort, cancellation, cleanup errors and complete/partial TAR checksum
scopes. Its independently built gzip optional-header fixture is verified by Python zlib and exercises FTEXT, FEXTRA,
FNAME, FCOMMENT and FHCRC. Valid byte-split headers decode; corrupt FHCRC, reserved flags, invalid methods and
unterminated optional fields reject through the native header parser. Current `tests/fixtures/compression/create.ts`
uses built-in Node zlib and records its own source/runtime identity; it does not claim to reproduce the historical
Python producer bytes. `tests/codec/consumer.test.ts` sends all three native encodings to a separate Node zlib consumer
and a gzip TAR to native libarchive (`bsdtar`), with 10-second and 64-KiB subprocess-output bounds. These are
compatibility and resource controls, not a complete compression conformance corpus or performance result.

`tests/codec/gzip.test.ts` and `tests/codec/zlib.test.ts` exercise portable reads with stored, fixed and dynamic blocks,
output larger than 64 KiB, corrupt framing, budgets and cancellation. The restricted catalog runner also uses this suite
and `tests/archive/ar.test.ts` to exercise compressed TAR through the public reader with host compression unavailable.
`tests/codec/encode.test.ts` sends portable output for all three profiles to zlib and exercises a gzip TAR round trip
through the public writer and scanner. The browser suite sends transferable or shared input to a Worker and checks its
output with the browser decoder. `bench/codec/encode.bench.ts` compares fixed and stored encoding with Web Streams
overhead with two input chunk sizes. It excludes the public codec budget wrapper.

The API follows the [WHATWG Compression Streams specification](https://compression.spec.whatwg.org/), with format
definitions from [RFC1950](https://www.rfc-editor.org/rfc/rfc1950), [RFC1951](https://www.rfc-editor.org/rfc/rfc1951)
and [RFC1952](https://www.rfc-editor.org/rfc/rfc1952). This implementation supports the three profiles listed here;
newer native codec names do not automatically expand its public profile set.

## Use the Rust decoder and bindings

`opfs_core::deflate::Decoder` resumes raw DEFLATE across caller-owned input and output slices. It borrows a history
window and keeps only the current bit, block and match state. Its step reports the exact input prefix it acquired and
the decoded prefix it wrote. Use `opfs_core::deflate::decode` to verify one complete raw, zlib or gzip stream. Provide a
decoded ceiling and a block ceiling along with the available input. A failed step leaves its output provisional. A
caller can stop at a step boundary and discard the state to cancel.

The Node-API, C ABI, and raw and embedded Wasm facades expose `readDeflate(source, format, length)` for exact buffered
reads. Supply the expected decoded length from trusted application or container metadata. The shared binding caps
compressed input at 32 MiB and output at 16 MiB. The C ABI leaves the destination untouched on error. Pass
`{ deflate: true }` when opening a C ABI library to require the additive symbol. The buffered operation validates record
framing before returning the output.

Pass a loaded backend as `native` to `decompressStream()` or to a ZIP method-8 read. The source still uses Web Streams
or an addressable ZIP source. The backend holds only a history window, framing state and one bounded staging span. Read
a returned stream to EOF for the final-block and trailer checks. Cancelling retires both the decoder and the producer.
The TypeScript path remains available.

```ts
import { decompressStream } from "@okikio/opfs/codec/native";
import { createRawEmbeddedWasmNative } from "@okikio/opfs/native/embedded-raw";

export async function unpack(input: ReadableStream<Uint8Array>, sink: WritableStream<Uint8Array>) {
  using native = await createRawEmbeddedWasmNative();
  await decompressStream(input, "gzip", { native, maxDecodedBytes: 16 * 1024 * 1024 }).pipeTo(sink);
}
```

Cargo consumers can use `FrameDecoder` for incremental gzip and zlib and `Decoder` for raw DEFLATE with container-owned
framing. Consumers of the low-level foreign adapters can call `createDeflateDecoder(format, limits)` instead. Each step
accepts at most 64 KiB of input and output. Advance the input by the returned `read` count, feed the unconsumed bytes
again, and mark physical EOF with `finalInput: true`. A stream can confirm EOF with a final empty call. Dispose the
decoder on completion, error or early stop. An opened C ABI library requires `{ deflateStreaming: true }` for the
additive streaming symbols.

For a concatenated gzip source, use `decode_gzip_members` or `FrameDecoder::new_gzip_members` in Cargo. A loaded backend
exposes `createGzipMembersDecoder(limits)` when it supports the operation. Pass it as `native` with
`concatenatedGzip: true` to `decompressStream`. The portable reader handles the stream if the backend lacks that method
or the requested byte limits exceed the foreign 32-bit counters. Enable `{ deflateGzipMembers: true }` when loading a C
ABI library to require the concatenated decoder.

The C and Wasm ABIs expose `opfs_deflate_gzip_members()` to advertise their decoder-only selector. Pass the returned
selector, currently `3`, to `opfs_deflate_open` for streaming reads or `opfs_deflate_read` for an exact buffered read.
The existing gzip selector `2` still verifies one member and rejects additional bytes. Both modes require physical EOF.

For zlib dictionaries, Cargo exposes `decode_zlib_with_dictionary` and `FrameDecoder::new_zlib_with_dictionary`. The
JavaScript stream selects `createZlibDictionaryDecoder` when the injected backend supports it and the byte limits fit
the foreign counters. Otherwise it uses TypeScript. Set `{ zlibDictionary: true }` when opening a C ABI library. The
additive C and Wasm constructor `opfs_zlib_dictionary_open` takes an identifier computed over the complete dictionary
and its final 32 KiB or fewer. It copies the suffix during the call. The same step and close functions serve the
resulting handle.

Cargo writes with `FixedEncoder::new_zlib_with_dictionary` and caller-owned scratch of at most
`ZLIB_DICTIONARY_SCRATCH_BYTES`. The C ABI options include `{ zlibDictionaryWrite: true }` to load the additive
`opfs_zlib_dictionary_write_open` constructor. Wasm exposes the same constructor. It copies the prepared suffix at open,
then uses the existing step and close protocol. The output budget includes the six-byte dictionary header and four-byte
zlib trailer.

The C ABI exposes `opfs_deflate_open`, `opfs_deflate_step` and the existing `opfs_close`. The step call writes a receipt
with two little-endian u32 counts for the consumed and written prefixes. The receipt and output remain untouched on
error. Status 0 requests input, status 1 requests output, and status 2 confirms verification at EOF. Both Wasm artifacts
use the same DEFLATE decoder. It copies history spans in bulk and expands overlapping matches from the bytes already
written in the current output span. The Cargo tests compare the resulting history and output against a bytewise
reference, including when the caller pauses mid-match.

Run `node bench/native/deflate.bench.ts` with Node to measure buffered and streaming gzip and three 512 KiB raw DEFLATE
workloads. The latter vary match distance and overlap. The timed callback includes the Wasm call and returned bytes.
Fixture compression and Wasm initialization happen during benchmark setup.

## Write stored streams from Rust

`opfs_core::deflate::encode_stored` writes a complete raw, zlib or gzip stream into a caller-owned output slice. Use
`stored_size(format, plain_bytes)` to calculate the exact capacity before calling it. `EncodeLimits` bounds plaintext
bytes, encoded bytes and the block count. A refused buffered write leaves the destination untouched.

For incremental writing, construct `StoredEncoder` with a caller-owned `[u8; STORED_SCRATCH_BYTES]`. Each
`step(input, output, final_input)` returns the read and written prefix sizes. On `Status::Input`, keep the written
prefix and supply more plaintext. On `Status::Output`, keep the written prefix and resubmit the unread suffix with the
same final flag. Set `final_input` only on the last span, which may be empty. Keep draining until `Status::Done`
confirms that the last block and any wrapper trailer were written. Drop the encoder and discard a partial result on
cancellation or error.

Buffering and streaming produce the same bytes as TypeScript with `portableCompression: "stored"`. Both Rust APIs are
available without Cargo features. The fixture manifest generated with Python zlib verifies the bytes across short spans,
exact block boundaries and multiple blocks. The same Rust tests run under WASI Preview 1.

Use `writeDeflate(source, format, maxOutputBytes?)` on a loaded Node-API, C ABI or Wasm backend to write a complete
buffered stream. The binding admits up to 16 MiB of plaintext and returns owned encoded bytes. It computes the exact
size, including wrapper and block overhead, before checking the optional output budget. Open the FFI backend with
`{ deflateWrite: true }` to require the additive symbol.

The C ABI function `opfs_deflate_write` takes format selector 0 for raw DEFLATE, 1 for zlib or 2 for gzip. It requires
the exact encoded destination length. It accepts a null source only with zero input length and leaves the destination
untouched on refusal. The raw Wasm module exposes the same function. Workers exercise raw, inline and gzip-embedded Wasm
in Chromium, Firefox and WebKit using transfers, shared buffers and concurrent writes into shared linear memory. Pass a
loaded backend as `native` to `compressStream()` or in the `compression` options to `createCompressedTar()` to select
its incremental stored writer. Input budgets and producer cancellation stay in the public stream wrapper. The wrapper
opens the foreign writer on the first input write or producer EOF and disposes it after complete output, cancellation or
failure. A backend without an encoder uses the host or TypeScript path.

```ts
import { compressStream } from "@okikio/opfs/codec/native";
import { createRawEmbeddedWasmNative } from "@okikio/opfs/native/embedded-raw";

export async function writeGzip(source: ReadableStream<Uint8Array>, sink: WritableStream<Uint8Array>) {
  using native = await createRawEmbeddedWasmNative();
  await compressStream(source, "gzip", {
    native,
    compressionStrategy: "fixed",
    maxOutputBytes: 16 * 1024 * 1024,
  }).pipeTo(sink);
}
```

To drive the foreign state directly, use `createDeflateEncoder(format, limits)` with optional `maxSourceBytes`,
`maxOutputBytes` and `maxBlocks`. Each input and output span is at most 64 KiB. After a step requests output, preserve
the unread suffix and final flag. Open the FFI backend with `{ deflateWriteStreaming: true }` to require the incremental
writer. The raw ABI opens with `opfs_deflate_write_open`, advances with `opfs_deflate_step` and releases the handle with
`opfs_close`. A failed step leaves its destination and eight-byte progress receipt untouched.

### Encode fixed matches from Cargo

Use `opfs_core::deflate::encode_fixed` for one complete stream or `FixedEncoder` for caller-supplied input and output
spans. Provide `FIXED_SCRATCH_BYTES` of byte scratch and `FIXED_MATCH_SLOTS` of `u16` scratch once per encoder. The
encoder performs no allocation and keeps its match search within the current 16 KiB block.

`stored_size` gives a sufficient capacity for any input. A smaller buffer can work when fixed matches reduce the output.
The encoder checks the encoded budget as it selects each block. Discard the output if a call fails. An incremental
caller must resubmit the unread suffix and keep the final flag when a step requests more output. The stream is complete
when it reports `Status::Done`.

The same bytes are emitted by the TypeScript fixed profile. Independent zlib checks cover raw, zlib and gzip framing,
including mixed fixed and stored blocks and the final trailer.

Fixed encoding scans candidate matches with portable integer words by default. Enable the Cargo `native-simd` feature
for SSE2 on x86-64 or NEON on little-endian ARM64 when the target enables those instructions. The SIMD Wasm artifact
uses 128-bit vectors for the same scan. The scan changes neither the selected match nor the wire output. Match-heavy
input benefits most. High-entropy input still spends most of its time emitting literals.

Use `writeFixedDeflate(source, format, maxOutputBytes?)` for a buffered result from Node-API, C ABI or Wasm. The fixed
writer checks the actual encoded size against the budget, even when the equivalent stored stream would be larger. For
direct control of input and output spans, use `createFixedDeflateEncoder(format, limits)`. Open the C ABI backend with
`{ deflateWriteFixed: true }` to require both fixed-write symbols. The raw C and Wasm ABI expose
`opfs_deflate_fixed_open` and `opfs_deflate_fixed_write`. The buffered call returns the written byte count or a negative
status and leaves the destination untouched on refusal. The stateful call uses the same step and close protocol as the
stored writer.

### Encode a complete stream with native threads

Enable the `opfs-core` Cargo feature `threads` and call `encode_fixed_parallel` with the format, complete input,
destination and budgets. Pass a nonzero worker limit. The encoder uses at most four workers and runs smaller inputs
below 256 KiB sequentially. Workers own bounded batches of eight 16 KiB blocks. The caller assembles them in order, runs
the wrapper checksum, and joins the workers before returning. Discard the destination if the call returns a budget or
worker error. For incremental input or Wasm, use the sequential APIs.

```rust
use opfs_core::deflate::{EncodeLimits, Format, encode_fixed_parallel, stored_size};
use std::num::NonZeroUsize;

let source = vec![b'A'; 4 * 1024 * 1024];
let capacity = stored_size(Format::Gzip, source.len()).unwrap();
let mut output = vec![0; capacity];
let limits = EncodeLimits {
    input_bytes: source.len(),
    output_bytes: capacity,
    blocks: source.len() / (16 * 1024) + 1,
};
let size = encode_fixed_parallel(
    Format::Gzip, &source, &mut output, limits, NonZeroUsize::new(4).unwrap(),
).unwrap();
let gzip = &output[..size];
```

For a preset dictionary, call `encode_zlib_dictionary_parallel` with the original dictionary. Allow four additional
bytes beyond `stored_size(Format::Zlib, ...)` when the dictionary is nonempty. The first worker borrows only the
retained suffix and first block. Other workers prepare their ordinary self-contained blocks.

### Use the threaded writer from JavaScript or C

`createNodeNative(addon)` exposes `writeFixedDeflateParallel` when the addon exports it. For C ABI through JavaScript,
pass `{ deflateWriteFixedParallel: true }` to `createFfiNative` to require the symbol when opening the library. The
default native builds include this capability. A native build with Cargo's default features disabled can expose it by
enabling `threads`.

```ts
const write = native.writeFixedDeflateParallel;
if (write) {
  const gzip = write(source, "gzip", 4, maxOutputBytes);
}
```

The worker limit is a positive 32-bit integer. The encoder uses at most four workers and joins them before the
synchronous call returns. It can borrow a private, fixed backing for the duration of the call. If the source is backed
by shared memory, the JavaScript adapters copy the bytes first. Synchronize concurrent writers before making the call
when the input must represent a consistent snapshot.

```c
int32_t opfs_deflate_fixed_write_parallel(
    const uint8_t *source, size_t source_len, uint32_t format,
    uint8_t *destination, uint32_t capacity, uint32_t workers);
```

Use `<stdint.h>` and `<stddef.h>` for the declaration. The format codes are `0` for raw, `1` for zlib, and `2` for gzip.
The call returns the byte count or a negative status, including `-14` for worker failure. Provide disjoint source and
destination ranges and keep them valid until the call returns. The source must be immutable and the destination
exclusively writable. A null source is allowed at length zero. On failure the destination keeps its original bytes. On
success only the returned byte count is written.

The dictionary-specific method is `native.writeZlibDictionaryParallel(source, dictionary, workers, maxOutputBytes)`.
Enable `{ zlibDictionaryParallel: true }` when opening C ABI from JavaScript. The C symbol
`opfs_deflate_fixed_dictionary_write_parallel` takes the full dictionary's Adler32 and its suffix instead of a format
selector. Input and suffix stay readable until the workers join, and the destination is published only on success.

```c
int32_t opfs_deflate_fixed_dictionary_write_parallel(
    const uint8_t *source, size_t source_len, uint32_t dictionary_id,
    const uint8_t *suffix, uint32_t suffix_len, uint8_t *destination,
    uint32_t capacity, uint32_t workers);
```

### Encode one stream in browser Workers

Use `encodeDeflateParallel` from `@okikio/opfs/codec/parallel` for a complete raw DEFLATE, zlib, or gzip stream. Supply
a factory for dedicated Workers. Each Worker runs the same fixed match search as the portable writer. The caller orders
their batches, chooses fixed or stored blocks using the actual bit offset, and writes the final checksum.

For zlib only, pass `zlibDictionary` alongside the buffered `encodeDeflateParallel` options. With `compressStream`, pass
it next to `parallelDeflate`. An empty dictionary writes ordinary zlib. The first Worker receives the suffix in its job
or in a read-only region of shared Wasm memory, according to the selected transport. The owner still emits a single
header and trailer. It stops every Worker before retiring the buffers after cancellation.

```ts
// deflate-worker.ts
import { serveDeflateWorker } from "@okikio/opfs/codec/parallel";

serveDeflateWorker(self);
```

```ts
import { encodeDeflateParallel } from "@okikio/opfs/codec/parallel";

const gzip = await encodeDeflateParallel(bytes, "gzip", {
  createWorker: () => new Worker(new URL("./deflate-worker.ts", import.meta.url), { type: "module" }),
  workers: 4,
  maxOutputBytes: 4 * 1024 * 1024,
  signal,
});
```

The encoder caps the input at 16 MiB and snapshots it before starting any Worker. Transfer mode is the default and moves
copies of the batches. Set `memory: "shared"` to give dedicated Workers read access to one snapshot instead. In browsers
that mode needs `SharedArrayBuffer` and a cross-origin isolated page. The caller retains its original input in both
modes. Use a trusted Worker script because it receives plaintext.

The encoder runs locally for inputs smaller than 256 KiB, a one-Worker limit, or when no factory is supplied. A Worker
owns at most one 128 KiB batch at a time. The default reply timeout is 30 seconds per batch. Completion, timeout,
cancellation, and a refused budget all terminate the Workers created by that call. Pass `maxOutputBytes` to bound the
complete wire output. Use `compressStream` when the input arrives as a stream.

#### Use Wasm for Worker match search

Give `serveDeflateWorker` a `loadWasm` callback to run each batch in a private Wasm instance. The callback runs once per
Worker on its first batch. The main thread still orders the batches, applies the bit carry and appends the wrapper
checksum. Transfer mode copies each input batch. Shared input mode gives the Workers one JavaScript snapshot. Each Wasm
instance copies its assigned bytes into its own linear memory and returns an owned result.

```ts
// deflate-worker.ts
import { serveDeflateWorker } from "@okikio/opfs/codec/parallel";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

serveDeflateWorker(self, { loadWasm: () => createEmbeddedWasmNative() });
```

Use `createWasmNative` with the raw `opfs.wasm` asset, `createRawEmbeddedWasmNative` for a base64-embedded module, or
`createEmbeddedWasmNative` for a gzip-embedded module. Choose `opfs-simd.wasm` or the embedded `"simd"` variant when the
host supports Wasm SIMD. Explicit Wasm load and capability errors reject the Worker job. Omitting the loader selects
TypeScript. If an application owns the Worker scope independently, call the asynchronous release returned by
`serveDeflateWorker` to remove its listener and dispose the loaded instance.

#### Share Wasm linear memory across Workers

Use the imported-memory module when all Workers should read one snapshot directly from Wasm memory. The browser page
must be cross-origin isolated. Supply a fresh dedicated Worker for each lane as in the browser example above. The Worker
script only needs to call `serveDeflateWorker(self)` because the coordinator sends the compiled module and lane
addresses with the first batch.

```ts
import { encodeDeflateParallel } from "@okikio/opfs/codec/parallel";
import { compileEmbeddedSharedWasm } from "@okikio/opfs/native/shared";

const sharedWasm = await compileEmbeddedSharedWasm("scalar", "gzip");
const encoded = await encodeDeflateParallel(bytes, "gzip", {
  createWorker: () => new Worker(new URL("./deflate-worker.ts", import.meta.url), { type: "module" }),
  memory: "wasm-shared",
  sharedWasm,
  workers: 4,
  maxOutputBytes: 4 * 1024 * 1024,
  signal,
});
```

Use `compileSharedWasm` with the raw asset at `@okikio/opfs/native/shared/opfs.wasm` or
`@okikio/opfs/native/shared/opfs-simd.wasm`. The embedded loader also accepts `"inline"` for the base64 asset and
`"simd"` when the host supports Wasm SIMD. `mise run build:wasm -- --shared` regenerates all six artifacts with the
pinned nightly. `mise run check:wasm -- --shared` checks reproducibility.

The coordinator owns the arena for one operation. Each Worker receives a separate stack, thread-local storage and
destination. It publishes an output extent atomically before the caller reads that range. The caller assembles the wire
stream in order and copies each candidate result before reusing that lane. Failure or cancellation terminates the
workers and discards the arena as a unit. Nonparallel calls below 256 KiB or capped at one Worker use the local
TypeScript encoder.

#### Feed an incremental source

Use the same Worker script with `compressStream` when the application reads from a file, archive producer, or response.
Supply the Worker options inside `parallelDeflate` and keep limits and cancellation on the outer stream options.

```ts
import { compressStream } from "@okikio/opfs/codec/native";

await compressStream(source, "gzip", {
  parallelDeflate: {
    createWorker: () => new Worker(new URL("./deflate-worker.ts", import.meta.url), { type: "module" }),
    workers: 2,
  },
  maxSourceBytes: 64 * 1024 * 1024,
  maxOutputBytes: 64 * 1024 * 1024,
  signal,
}).pipeTo(destination);
```

Use the same `memory` and `sharedWasm` options shown above to select shared JavaScript or Wasm memory. Pass
`parallelDeflate: {}` to select the fixed writer in the calling runtime without requiring Workers or Wasm. The
incremental writer stages at most one wave of 128 KiB batches for up to four Workers, plus bounded source and output
buffers. It starts on demand, writes batches in source order, and can reuse the staging space after all replies from the
wave arrive. It releases the source and terminates any Workers on EOF, cancellation, timeout, or failure.

A budget failure rejects the stream. A consumer may already have received a prefix, so commit a destination object only
after the pipe finishes. The 16 MiB limit on the buffered function does not apply to this path. Use `maxSourceBytes` and
`maxOutputBytes` to set the limits for the operation.

## Optional Brotli and Zstandard

```ts
import { decompressStream } from "@okikio/opfs/codec/native";

export function decodePreview(input: ReadableStream<Uint8Array>, signal: AbortSignal) {
  return decompressStream(input, "brotli", {
    signal,
    maxSourceBytes: 1024 * 1024,
    maxDecodedBytes: 4 * 1024 * 1024,
    maxOutputBytes: 4 * 1024 * 1024,
    outputChunkBytes: 4096,
  });
}
```

The returned stream owns the acquired input reader. Consume or cancel it; importing this module does not acquire a
codec. Brotli follows RFC7932 and is now included by the [Compression Standard](https://compression.spec.whatwg.org/).
`zstd` names a host extension and is not part of that standard's current format enum. Both formats require native
support for the selected direction. The reviewed living-standard revision is
[`94b42518d2c2f97e64bd5a483d6deb8c8f14c365`](https://compression.spec.whatwg.org/commit-snapshots/94b42518d2c2f97e64bd5a483d6deb8c8f14c365/);
that immutable snapshot records the review, while the living standard remains the current reference. Unsupported
constructors fail synchronously before acquiring the input reader; the library does not substitute Node modules,
download a codec or add a runtime package. No version string is used as a capability oracle. The installed Deno2.9.8,
Node26.13.0 and Bun1.4.2 support Brotli; only Bun's native Web stream constructors support Zstandard in this recorded
environment. These observations do not promise support in older runtimes or browsers.

Brotli has no content checksum. Zstandard can include optional frame checksums, but this wrapper neither parses their
presence nor independently verifies them. Native parsing, dictionaries, window allocation, concatenated frames and
trailing-data acceptance remain host behavior. Successful native EOF therefore reports `compression.integrity: "none"`
in the TAR composition for both formats. It is not proof of authenticated content or strict single-frame conformance. A
trusted expected digest/length is still needed when those properties matter. Early TAR preview remains incomplete and
does not certify unseen content. Existing input/output/work limits, cancellation and native-allocation limits apply.

Independent signed Debian `brotli`1.0.9-2+deb12u1 and `zstd`1.5.4+dfsg2-5 CLIs produce and independently decode the
retained binary/empty fixtures. Tests compare complete authored bytes across tiny chunks, reject truncated fixtures and
excess decoded work on supported hosts, compose a TAR and exercise explicit refusal on unsupported hosts. Those cases
establish their exercised profiles, not all dialects or native codec implementations. See the
[retained fixture receipt](https://github.com/okikio/opfs/blob/cfa022f/tests/fixtures/compression/NATIVE.md) for
reproduction instructions and source/encoded-byte hashes; no producer executable enters the package.
